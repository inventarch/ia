import { isPurposePlaceholder, isPurposeUnset } from '@inventarch/language';
import type { CompiledField, CompiledRecord, CompiledValue } from '@inventarch/language';
import { reaches } from '@inventarch/graph';
import type { DirectedRow, Node } from '@inventarch/graph';
import type { ReadHandle } from '@inventarch/db';
import { RuntimeError } from './errors.js';
import { bodyOf, statedText, valueText } from './render.js';
import { freeze } from './types.js';

/**
 * Shared scoped workspace-purpose and `@work-kind` projection (WIR-4, `#152`).
 *
 * Pure, read-only, deterministic projection over a `ReadHandle` through an explicit scope token `within`:
 * - Omits band-0 (`runtime`) records.
 * - Never performs implicit KB reads, never executes methods, never writes.
 * - Respects narrowed scopes strictly (PT5: never reads `unadmitted` or `report.findings` when `!isCompleteScope`).
 * - Enforces fail-closed revision gating on complete scopes: if any band-100 `@workspace`, `@work-kind` or
 *   unidentified record in the workspace's authored closure failed admission (or has an `IA-COMP-WORK-KIND` error),
 *   withholds the entire workspace's work-kind discovery (`status: 'invalid-revision'`, `workKinds: []`,
 *   `retiredWorkKinds: []`) rather than serving unaffected siblings or stale data.
 */

export type WorkKindDeliveryView =
  | { readonly kind: 'words'; readonly words: readonly string[] }
  | { readonly kind: 'artifact'; readonly artifactType: string; readonly artifactSet: string };

export interface WorkKindKnowledgeView {
  readonly reads: readonly string[];
  readonly readRefs: readonly string[];
  readonly readSources: readonly string[];
  readonly keeps: readonly string[];
  readonly keepRefs: readonly string[];
  readonly keepSources: readonly string[];
}

export type WorkKindStatus = 'active' | 'retired' | 'unknown';

/** Default cap on active/retired work kinds rendered in `PositionBody` and `PositionPacket` (matches `LISTED = 48`). */
export const WORK_KINDS_LIMIT = 48;

export interface WorkKindView {
  /** Canonical `@work-kind` identity (`workspace-system/definition/work-kind/<name>`). */
  readonly id: string;
  /** Stable workspace-local slug (`owner.local-id`). */
  readonly localId: string;
  /** Owning admitted `@workspace` identity (`owner.workspace`). */
  readonly ownerWorkspace: string;
  /** Owning `@workspace` name (or authored name when owner lies outside a narrowed scope). */
  readonly workspaceName: string;
  /** Local display shorthand `<workspaceName>#<localId>`. */
  readonly shorthand: string;
  /** What transformation this work kind performs (`meaning.says`). */
  readonly transforms: string;
  /** Question answered (`meaning.answers`). */
  readonly answers: string;
  readonly knowledge: WorkKindKnowledgeView;
  readonly delivery: WorkKindDeliveryView;
  readonly destination: string;
  readonly acceptance: string;
  /** Graph G13 record digest. */
  readonly digest: string;
  /** Superseded `@work-kind` identity when this record supersedes an earlier one. */
  readonly supersedes?: string;
  /** Whether the read scope is a complete whole-workspace scope (`handle.isCompleteScope`). */
  readonly scopeComplete: boolean;
  /**
   * Lifecycle status of this work kind in the current view:
   * - `'unknown'` when the owning workspace is `invalid-revision` on a complete scope (withheld fail-closed).
   * - `'retired'` when another admitted same-owner `@work-kind` supersedes this record.
   * - `'active'` otherwise (qualified as scope-only when `scopeComplete === false`).
   */
  readonly status: WorkKindStatus;
  /** True when another admitted same-owner `@work-kind` supersedes this record (false when `status === 'unknown'`). */
  readonly retired: boolean;
  /** Identity of the same-owner replacement that directly supersedes this record when `retired` is true. */
  readonly supersededBy?: string;
  /** Present and `true` only when the owning workspace failed admission on a complete scope (`status === 'unknown'`). */
  readonly revisionInvalid?: true;
}

export interface WorkspacePurposeFinding {
  readonly code: string;
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

export type WorkspacePurposeStatus =
  | 'ready'
  | 'missing-purpose'
  | 'placeholder'
  | 'orientation-only'
  | 'invalid-revision';

export interface WorkspacePurposeView {
  readonly workspace: string;
  readonly name: string;
  readonly authoredRevision: string;
  readonly status: WorkspacePurposeStatus;
  readonly scopeComplete: boolean;
  readonly purpose?: {
    readonly says: string;
    readonly selectWhen?: string;
    readonly avoidWhen?: string;
  };
  readonly placeholder: boolean;
  readonly decides: readonly string[];
  /** Active (non-retired) `@work-kind` records owned by this workspace, sorted by `localId` then `id`. */
  readonly workKinds: readonly WorkKindView[];
  /** Superseded `@work-kind` records owned by this workspace, sorted by `localId` then `id`. */
  readonly retiredWorkKinds: readonly WorkKindView[];
  /** Count of active work kinds omitted past the display limit (present only when truncated). */
  readonly truncatedWorkKinds?: number;
  /** Count of retired work kinds omitted past the display limit (present only when truncated). */
  readonly truncatedRetiredWorkKinds?: number;
  /** Present only on complete scopes when `status === 'invalid-revision'`. */
  readonly invalidFindings?: readonly WorkspacePurposeFinding[];
}

const WORK_KIND_CODE = 'IA-COMP-WORK-KIND';
const SCOPE_ONLY_NOTE = '(this scope only; not checked for errors)';
const isPublicWorkspace = (node: Node): boolean =>
  node.discriminator === 'workspace' && node.system === 'workspace-system';
const isPublicWorkKind = (node: Node): boolean =>
  node.discriminator === 'work-kind' && node.system === 'workspace-system';
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const posix = (path: string): string => path.replaceAll('\\', '/');
const dirOf = (path: string): string => {
  const norm = posix(path);
  const slash = norm.lastIndexOf('/');
  return slash < 0 ? '' : norm.slice(0, slash);
};

function fieldsAt(node: CompiledRecord, section: string, key: string): readonly CompiledField[] {
  return node.sections
    .filter((s) => s.name === section)
    .flatMap((s) => s.fields)
    .filter((f): f is CompiledField => 'key' in f && f.key === key && f.when === undefined);
}

function valuesAt(node: CompiledRecord, section: string, key: string): readonly CompiledValue[] {
  return fieldsAt(node, section, key).flatMap((f) => (f.value.kind === 'list' ? f.value.items : [f.value]));
}

function textsAt(node: CompiledRecord, section: string, key: string): readonly string[] {
  return valuesAt(node, section, key).flatMap((v) => ('text' in v ? [v.text] : []));
}

function isAuthoredWorkspacePath(path: string): boolean {
  const norm = posix(path);
  return norm.startsWith('.ia/src/') && !norm.startsWith('.ia/src/systems/') && !norm.startsWith('.ia/src/floor/');
}

function isAuthoredSourcePath(path: string): boolean {
  const norm = posix(path);
  return norm.startsWith('.ia/src/') && !norm.startsWith('.ia/src/floor/');
}

function systemMemberRoot(path: string): string | undefined {
  const norm = posix(path);
  const match =
    /^(\.ia\/(?:(?:(?:adopted|open)\/[a-z][a-z0-9-]*|distributions\/store)\/[a-f0-9]{64}\/\.ia\/)?src\/systems\/([^/]+))\//.exec(
      norm,
    ) ?? /^((?!\.ia\/)(?:[^/]+\/)+\.ia\/src\/systems\/([^/]+))\//.exec(norm);
  return match?.[1];
}

interface ViewState {
  readonly read: { readonly within: string } | undefined;
  readonly scopeComplete: boolean;
  readonly authoredRevision: string;
  readonly records: readonly Node[];
  readonly nodes: ReadonlyMap<string, Node>;
  readonly roots: readonly { readonly root: string; readonly placement: string; readonly workspace: string }[];
  readonly rowsOf: (identity: string) => readonly DirectedRow[];
}

function openViewState(handle: ReadHandle, within?: string): ViewState {
  const read = within === undefined ? undefined : { within };
  const snapshot = handle.snapshot(read);
  const records = snapshot.records.filter((node) => node.placement.kind !== 'runtime' && node.band !== 0);
  const nodes = new Map(records.map((node) => [node.identity, node] as const));
  const roots = handle.roots(read);
  const scopeComplete = within === undefined ? true : handle.isCompleteScope(within);
  const cache = new Map<string, readonly DirectedRow[]>();
  const rowsOf = (identity: string): readonly DirectedRow[] => {
    let rows = cache.get(identity);
    if (rows === undefined) {
      rows = handle.directedView(identity, read).filter((row) => nodes.has(row.counterpart));
      cache.set(identity, rows);
    }
    return rows;
  };
  return { read, scopeComplete, authoredRevision: snapshot.authoredRevision, records, nodes, roots, rowsOf };
}

function resolvedRefsAt(view: ViewState, node: Node, section: string, key: string): readonly string[] {
  const field = `${section}.${key}`;
  const targets = view
    .rowsOf(node.identity)
    .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === field)
    .map((row) => row.counterpart);
  const out: string[] = [];
  for (const value of valuesAt(node, section, key)) {
    if (value.kind !== 'ref') continue;
    const matched = targets.find((target) => {
      const counterpart = view.nodes.get(target);
      return (
        counterpart !== undefined &&
        counterpart.discriminator === value.discriminator &&
        counterpart.name === value.name.toLowerCase()
      );
    });
    out.push(matched ?? valueText(value));
  }
  return out;
}

function ownerInfoOf(
  view: ViewState,
  node: Node,
): { readonly ownerWorkspace: string; readonly workspaceName: string } | undefined {
  const targets = view
    .rowsOf(node.identity)
    .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'owner.workspace')
    .map((row) => row.counterpart);
  for (const target of targets) {
    const ws = view.nodes.get(target);
    if (ws !== undefined && isPublicWorkspace(ws)) {
      return { ownerWorkspace: ws.identity, workspaceName: ws.name };
    }
  }
  // Narrowed scope where the @work-kind is in scope but its owning @workspace is not: keep authored reference text
  // without disclosing any out-of-scope record identity beyond the canonical name implied by the authored ref.
  const authoredRef = valuesAt(node, 'owner', 'workspace').find((v) => v.kind === 'ref');
  if (authoredRef?.kind === 'ref') {
    const name = authoredRef.name.toLowerCase();
    return { ownerWorkspace: `workspace-system/definition/workspace/${name}`, workspaceName: name };
  }
  return undefined;
}

function buildWorkKindView(
  view: ViewState,
  node: Node,
  supersedesById: ReadonlyMap<string, string>,
  supersededById: ReadonlyMap<string, string>,
  revisionInvalid = false,
): WorkKindView | undefined {
  const owner = ownerInfoOf(view, node);
  const localId = statedText(node, 'owner.local-id');
  const transforms = statedText(node, 'meaning.says');
  const answers = statedText(node, 'meaning.answers') ?? '';
  const destination = statedText(node, 'delivery.destination') ?? '';
  const acceptance = statedText(node, 'delivery.acceptance') ?? '';
  if (owner === undefined || localId === undefined || transforms === undefined) return undefined;

  const words = textsAt(node, 'delivery', 'words');
  const artifactType = statedText(node, 'delivery.artifact-type');
  const artifactSet = resolvedRefsAt(view, node, 'delivery', 'artifact-set')[0];
  const delivery: WorkKindDeliveryView =
    words.length > 0
      ? { kind: 'words', words: [...words] }
      : { kind: 'artifact', artifactType: artifactType ?? '', artifactSet: artifactSet ?? '' };

  const supersedes = supersedesById.get(node.identity);
  const supersededBy = revisionInvalid ? undefined : supersededById.get(node.identity);
  const status: WorkKindStatus = revisionInvalid ? 'unknown' : supersededBy !== undefined ? 'retired' : 'active';

  return {
    id: node.identity,
    localId,
    ownerWorkspace: owner.ownerWorkspace,
    workspaceName: owner.workspaceName,
    shorthand: `${owner.workspaceName}#${localId}`,
    transforms,
    answers,
    knowledge: {
      reads: [...textsAt(node, 'knowledge', 'reads')],
      readRefs: [...resolvedRefsAt(view, node, 'knowledge', 'read-refs')],
      readSources: [...textsAt(node, 'knowledge', 'read-sources')],
      keeps: [...textsAt(node, 'knowledge', 'keeps')],
      keepRefs: [...resolvedRefsAt(view, node, 'knowledge', 'keep-refs')],
      keepSources: [...textsAt(node, 'knowledge', 'keep-sources')],
    },
    delivery,
    destination,
    acceptance,
    digest: node.digest,
    ...(supersedes === undefined ? {} : { supersedes }),
    scopeComplete: view.scopeComplete,
    status,
    retired: status === 'retired',
    ...(supersededBy === undefined ? {} : { supersededBy }),
    ...(revisionInvalid ? { revisionInvalid: true as const } : {}),
  };
}

function supersessionMaps(
  view: ViewState,
  workKinds: readonly Node[],
): {
  readonly supersedesById: ReadonlyMap<string, string>;
  readonly supersededById: ReadonlyMap<string, string>;
} {
  const supersedesById = new Map<string, string>();
  const supersededById = new Map<string, string>();
  const ownerMap = new Map<string, string>();
  for (const wk of workKinds) {
    const owner = ownerInfoOf(view, wk);
    if (owner !== undefined) ownerMap.set(wk.identity, owner.ownerWorkspace);
  }
  const sorted = [...workKinds].sort((a, b) => compare(a.identity, b.identity));
  for (const wk of sorted) {
    const out = view
      .rowsOf(wk.identity)
      .filter((row) => row.kind === 'edge' && row.predicate === 'supersede' && row.direction === 'out');
    for (const row of out) {
      const target = view.nodes.get(row.counterpart);
      if (target === undefined || !isPublicWorkKind(target)) continue;
      if (ownerMap.get(wk.identity) !== ownerMap.get(target.identity)) continue;
      supersedesById.set(wk.identity, target.identity);
      if (!supersededById.has(target.identity)) supersededById.set(target.identity, wk.identity);
    }
  }
  return { supersedesById, supersededById };
}

interface FolderBoundary {
  readonly root: string;
  readonly workspace: string;
  readonly explicit: boolean;
}

/**
 * Resolve which admitted workspace(s) own an authored source path under `.ia/src/` (outside `.ia/src/floor/`),
 * matching `#448` (`validateWorkKinds`):
 * - Explicit `composition.sources` `@authored` roots (including the workspace's own system folder when inside the root).
 * - Implicit system-folder or directory boundary for admitted workspaces without explicit roots.
 * - Refused `@workspace` records do NOT claim folder boundaries; refused `@work-kind` records instead carry their
 *   claimed `ownerWorkspace` directly on `handle.unadmitted` (`UnadmittedRecord.ownerWorkspace`), falling back to
 *   admitted folder boundaries only when no owner could be compiled or parsed.
 * - Longest matching root wins; at identical length, explicit declared roots win over implicit boundaries.
 */
function buildFolderBoundaries(view: ViewState): readonly FolderBoundary[] {
  const boundaries: FolderBoundary[] = [];
  const workspacesWithExplicitRoots = new Set<string>();
  for (const root of view.roots) {
    if (root.placement !== 'authored') continue;
    workspacesWithExplicitRoots.add(root.workspace);
    boundaries.push({ root: posix(root.root), workspace: root.workspace, explicit: true });
  }
  for (const node of view.records) {
    if (!isPublicWorkspace(node) || node.band !== 100 || node.placement.kind !== 'authored') continue;
    if (!isAuthoredSourcePath(node.source.path)) continue;
    if (workspacesWithExplicitRoots.has(node.identity)) continue;
    const implicitRoot = systemMemberRoot(node.source.path) ?? dirOf(node.source.path);
    if (implicitRoot !== '') boundaries.push({ root: implicitRoot, workspace: node.identity, explicit: false });
  }
  return boundaries;
}

function folderOwnersOf(boundaries: readonly FolderBoundary[], rawPath: string): ReadonlySet<string> {
  const path = posix(rawPath);
  if (!isAuthoredSourcePath(path)) return new Set();
  let bestLen = -1;
  let bestExplicit = false;
  const owners = new Set<string>();
  for (const boundary of boundaries) {
    if (!reaches(boundary.root, path)) continue;
    const len = boundary.root.length;
    if (len > bestLen || (len === bestLen && boundary.explicit && !bestExplicit)) {
      bestLen = len;
      bestExplicit = boundary.explicit;
      owners.clear();
      owners.add(boundary.workspace);
    } else if (len === bestLen && boundary.explicit === bestExplicit) {
      owners.add(boundary.workspace);
    }
  }
  return owners;
}

function invalidFindingsForWorkspace(
  handle: ReadHandle,
  view: ViewState,
  workspaceId: string,
  wsNode: Node | undefined,
  hasOwnedWorkKinds: boolean,
): readonly WorkspacePurposeFinding[] {
  if (!view.scopeComplete) return [];
  // Non-authored (e.g. adopted/open) admitted workspaces do not own band-100 `.ia/src/` authored closures.
  if (wsNode !== undefined && (wsNode.band !== 100 || wsNode.placement.kind !== 'authored')) return [];

  const boundaries = buildFolderBoundaries(view);
  const inFolderClosure = (rawPath: string): boolean => folderOwnersOf(boundaries, rawPath).has(workspaceId);

  // Known band-100 authored workspaces (admitted or refused in `handle.unadmitted`). A refused `@work-kind`'s
  // claimed `ownerWorkspace` is trusted only when it names a known workspace; otherwise (no parsed owner, mistyped
  // owner such as `@workspace demoo`, or stale owner after renaming a workspace) fall back to admitted folder
  // ownership so the enclosing workspace closes fail-closed instead of silently serving stale kinds.
  const knownWorkspaces = new Set<string>();
  for (const node of view.records) {
    if (isPublicWorkspace(node) && node.band === 100 && node.placement.kind === 'authored') {
      knownWorkspaces.add(node.identity);
    }
  }
  for (const entry of handle.unadmitted) {
    if (
      entry.band === 100 &&
      entry.identity !== undefined &&
      entry.identity.startsWith('workspace-system/definition/workspace/') &&
      isAuthoredSourcePath(entry.path)
    ) {
      knownWorkspaces.add(entry.identity);
    }
  }
  const knownOwner = (owner: string | undefined): string | undefined =>
    owner !== undefined && knownWorkspaces.has(owner) ? owner : undefined;

  // Rule 1: read each refused `@work-kind`'s claimed owner directly from `handle.unadmitted` (`ownerWorkspace`)
  // when that workspace exists (admitted or refused in `handle.unadmitted`), falling back to admitted folder
  // boundaries otherwise.
  const explicitOwnerByKind = new Map<string, string>();
  for (const entry of handle.unadmitted) {
    const owner = knownOwner(entry.ownerWorkspace);
    if (
      entry.band === 100 &&
      entry.word === 'work-kind' &&
      entry.identity !== undefined &&
      owner !== undefined &&
      !explicitOwnerByKind.has(entry.identity)
    ) {
      explicitOwnerByKind.set(entry.identity, owner);
    }
  }
  const reportWorkKindIdentities = new Set<string>();
  for (const finding of handle.report.findings) {
    if (finding.severity !== 'error' || finding.code !== WORK_KIND_CODE) continue;
    if (finding.identity !== undefined) reportWorkKindIdentities.add(finding.identity);
  }

  const unique = new Map<string, WorkspacePurposeFinding>();
  const unidentified = new Map<string, WorkspacePurposeFinding>();
  const addTo = (map: Map<string, WorkspacePurposeFinding>, finding: WorkspacePurposeFinding): void => {
    const key = `${finding.path}\0${finding.line}\0${finding.code}\0${finding.message}`;
    if (!map.has(key)) map.set(key, finding);
  };

  for (const finding of handle.report.findings) {
    if (finding.severity !== 'error' || finding.code !== WORK_KIND_CODE) continue;
    if (finding.identity === workspaceId) {
      addTo(unique, { code: finding.code, path: finding.path, line: finding.line, message: finding.message });
      continue;
    }
    if (finding.identity?.startsWith('workspace-system/definition/workspace/')) continue;
    const explicitOwner = finding.identity === undefined ? undefined : explicitOwnerByKind.get(finding.identity);
    if (explicitOwner !== undefined) {
      if (explicitOwner === workspaceId) {
        addTo(unique, { code: finding.code, path: finding.path, line: finding.line, message: finding.message });
      }
    } else if (finding.path !== '' && inFolderClosure(finding.path)) {
      addTo(unique, { code: finding.code, path: finding.path, line: finding.line, message: finding.message });
    }
  }

  for (const entry of handle.unadmitted) {
    if (entry.band !== 100) continue;
    // Skip WORK_KIND_CODE entries already recorded at their exact field line from handle.report.findings.
    if (
      entry.finding.code === WORK_KIND_CODE &&
      entry.identity !== undefined &&
      reportWorkKindIdentities.has(entry.identity)
    ) {
      continue;
    }
    if (entry.identity === workspaceId) {
      addTo(unique, {
        code: entry.finding.code,
        path: entry.finding.path || entry.path,
        line: entry.finding.path === entry.path ? entry.finding.line : entry.line,
        message: entry.finding.message,
      });
      continue;
    }
    if (
      entry.word === 'work-kind' &&
      (entry.identity === undefined || entry.identity.startsWith('workspace-system/'))
    ) {
      const explicitOwner =
        knownOwner(entry.ownerWorkspace) ??
        (entry.identity === undefined ? undefined : explicitOwnerByKind.get(entry.identity));
      const belongsHere = explicitOwner !== undefined ? explicitOwner === workspaceId : inFolderClosure(entry.path);
      if (belongsHere) {
        addTo(unique, {
          code: entry.finding.code,
          path: entry.finding.path || entry.path,
          line: entry.finding.path === entry.path ? entry.finding.line : entry.line,
          message: entry.finding.message,
        });
      }
      continue;
    }
    if (entry.word === undefined && inFolderClosure(entry.path)) {
      addTo(unidentified, {
        code: entry.finding.code,
        path: entry.finding.path || entry.path,
        line: entry.finding.path === entry.path ? entry.finding.line : entry.line,
        message: entry.finding.message,
      });
    }
  }

  // Only include unidentified whole-file parse errors when this workspace actually participates in purpose / work-kind
  // features (or failed admission itself), keeping legacy 3.4.0 workspaces without purpose or @work-kind unchanged.
  const hasPurposeOrKindSurface =
    wsNode === undefined || wsNode.sections.some((s) => s.name === 'purpose') || hasOwnedWorkKinds || unique.size > 0;
  if (hasPurposeOrKindSurface) {
    for (const [key, finding] of unidentified) {
      if (!unique.has(key)) unique.set(key, finding);
    }
  }

  return [...unique.values()].sort(
    (a, b) => compare(a.path, b.path) || a.line - b.line || compare(a.code, b.code) || compare(a.message, b.message),
  );
}

function projectWorkspaceFromState(
  handle: ReadHandle,
  view: ViewState,
  workspaceId: string,
): WorkspacePurposeView | undefined {
  const wsNode = view.nodes.get(workspaceId);
  const unadmittedWs =
    wsNode === undefined && view.scopeComplete
      ? handle.unadmitted.find(
          (entry) => entry.band === 100 && entry.identity === workspaceId && isAuthoredSourcePath(entry.path),
        )
      : undefined;

  if (wsNode === undefined && unadmittedWs === undefined) return undefined;
  if (wsNode !== undefined && !isPublicWorkspace(wsNode)) return undefined;

  const name = wsNode?.name ?? unadmittedWs?.name ?? workspaceId.split('/').at(-1) ?? workspaceId;
  const purposeSays = wsNode === undefined ? undefined : statedText(wsNode, 'purpose.says');
  const rawSelectWhen = wsNode === undefined ? undefined : statedText(wsNode, 'purpose.select-when');
  const rawAvoidWhen = wsNode === undefined ? undefined : statedText(wsNode, 'purpose.avoid-when');
  const selectWhen = rawSelectWhen !== undefined && rawSelectWhen.trim().length > 0 ? rawSelectWhen : undefined;
  const avoidWhen = rawAvoidWhen !== undefined && rawAvoidWhen.trim().length > 0 ? rawAvoidWhen : undefined;
  const placeholder = purposeSays !== undefined && isPurposePlaceholder(purposeSays);
  const blankPurpose = purposeSays !== undefined && !placeholder && isPurposeUnset(purposeSays);
  const purpose =
    purposeSays === undefined || blankPurpose
      ? undefined
      : {
          says: purposeSays,
          ...(selectWhen === undefined ? {} : { selectWhen }),
          ...(avoidWhen === undefined ? {} : { avoidWhen }),
        };
  const decides = wsNode === undefined ? [] : [...textsAt(wsNode, 'composition', 'decides')];

  const allWorkKinds = view.records.filter(isPublicWorkKind);
  const ownedNodes =
    wsNode === undefined ? [] : allWorkKinds.filter((wk) => ownerInfoOf(view, wk)?.ownerWorkspace === workspaceId);

  const invalidFindings = invalidFindingsForWorkspace(handle, view, workspaceId, wsNode, ownedNodes.length > 0);
  if (wsNode === undefined || invalidFindings.length > 0) {
    return freeze({
      workspace: workspaceId,
      name,
      authoredRevision: view.authoredRevision,
      status: 'invalid-revision' as const,
      scopeComplete: view.scopeComplete,
      ...(purpose === undefined ? {} : { purpose }),
      placeholder,
      decides,
      workKinds: [],
      retiredWorkKinds: [],
      ...(view.scopeComplete && invalidFindings.length > 0 ? { invalidFindings } : {}),
    });
  }

  const { supersedesById, supersededById } = supersessionMaps(view, ownedNodes);
  const built = ownedNodes
    .map((wk) => buildWorkKindView(view, wk, supersedesById, supersededById))
    .filter((item): item is WorkKindView => item !== undefined)
    .sort((a, b) => compare(a.localId, b.localId) || compare(a.id, b.id));

  const workKinds = built.filter((item) => !item.retired);
  const retiredWorkKinds = built.filter((item) => item.retired);

  const status: WorkspacePurposeStatus =
    purpose === undefined
      ? 'missing-purpose'
      : placeholder
        ? 'placeholder'
        : workKinds.length === 0
          ? 'orientation-only'
          : 'ready';

  return freeze({
    workspace: workspaceId,
    name,
    authoredRevision: view.authoredRevision,
    status,
    scopeComplete: view.scopeComplete,
    ...(purpose === undefined ? {} : { purpose }),
    placeholder,
    decides,
    workKinds,
    retiredWorkKinds,
  });
}

/**
 * Bound a `WorkspacePurposeView`'s active and retired lists for display surfaces (`PositionBody`) so large workspaces
 * stay compact while reporting exact omitted counts. Views at or below `limit` are returned unchanged.
 */
export function boundWorkspacePurposeView(view: WorkspacePurposeView, limit = WORK_KINDS_LIMIT): WorkspacePurposeView {
  const truncatedWorkKinds = Math.max(0, view.workKinds.length - limit);
  const truncatedRetiredWorkKinds = Math.max(0, view.retiredWorkKinds.length - limit);
  if (truncatedWorkKinds === 0 && truncatedRetiredWorkKinds === 0) return view;
  return freeze({
    ...view,
    workKinds: truncatedWorkKinds > 0 ? view.workKinds.slice(0, limit) : view.workKinds,
    retiredWorkKinds: truncatedRetiredWorkKinds > 0 ? view.retiredWorkKinds.slice(0, limit) : view.retiredWorkKinds,
    ...(truncatedWorkKinds > 0 ? { truncatedWorkKinds } : {}),
    ...(truncatedRetiredWorkKinds > 0 ? { truncatedRetiredWorkKinds } : {}),
  });
}

/**
 * Internal helper allowing both explicit scope tokens (`projectWorkspacePurpose`) and root-view reads (`readBody` when
 * `within` is omitted).
 */
export function projectWorkspacePurposeInView(
  handle: ReadHandle,
  workspaceId: string,
  within?: string,
): WorkspacePurposeView | undefined {
  const view = openViewState(handle, within);
  return projectWorkspaceFromState(handle, view, workspaceId);
}

/**
 * Internal helper projecting one admitted `@work-kind` in a scope or root view.
 * On complete scopes, enforces the same owning-workspace `invalid-revision` gate as `projectWorkspacePurpose`:
 * when the owning workspace failed admission, returns `status: 'unknown'` and `revisionInvalid: true` rather than
 * claiming the sibling is `active` or `retired`.
 */
export function projectWorkKindInView(
  handle: ReadHandle,
  workKindId: string,
  within?: string,
): WorkKindView | undefined {
  const view = openViewState(handle, within);
  const node = view.nodes.get(workKindId);
  if (node === undefined || !isPublicWorkKind(node)) return undefined;
  const owner = ownerInfoOf(view, node);
  const ownerInvalid =
    view.scopeComplete &&
    owner !== undefined &&
    projectWorkspaceFromState(handle, view, owner.ownerWorkspace)?.status === 'invalid-revision';
  const allWorkKinds = view.records.filter(isPublicWorkKind);
  const { supersedesById, supersededById } = supersessionMaps(view, allWorkKinds);
  const built = buildWorkKindView(view, node, supersedesById, supersededById, ownerInvalid);
  return built === undefined ? undefined : freeze(built);
}

/**
 * Project one workspace's purpose and admitted `@work-kind` declarations through explicit scope token `within`.
 */
export function projectWorkspacePurpose(
  handle: ReadHandle,
  workspaceId: string,
  within: string,
): WorkspacePurposeView | undefined {
  if (typeof within !== 'string' || within.length === 0)
    throw new RuntimeError('IA-RUNTIME-REQUEST-INVALID', 'Runtime reads require an explicit scope token');
  return projectWorkspacePurposeInView(handle, workspaceId, within);
}

/**
 * Project one admitted `@work-kind` record through explicit scope token `within`.
 */
export function projectWorkKind(handle: ReadHandle, workKindId: string, within: string): WorkKindView | undefined {
  if (typeof within !== 'string' || within.length === 0)
    throw new RuntimeError('IA-RUNTIME-REQUEST-INVALID', 'Runtime reads require an explicit scope token');
  return projectWorkKindInView(handle, workKindId, within);
}

/**
 * Project every authored `@workspace` admitted in `within` (plus any unadmitted authored `@workspace` on a complete
 * scope), sorted deterministically by workspace identity.
 */
export function projectWorkspacesPurpose(handle: ReadHandle, within: string): readonly WorkspacePurposeView[] {
  if (typeof within !== 'string' || within.length === 0)
    throw new RuntimeError('IA-RUNTIME-REQUEST-INVALID', 'Runtime reads require an explicit scope token');
  const view = openViewState(handle, within);
  const workspaceIds = new Set<string>();
  for (const node of view.records) {
    if (isPublicWorkspace(node) && node.band === 100 && isAuthoredWorkspacePath(node.source.path)) {
      workspaceIds.add(node.identity);
    }
  }
  if (view.scopeComplete) {
    for (const entry of handle.unadmitted) {
      if (
        entry.band === 100 &&
        entry.word === 'workspace' &&
        entry.identity !== undefined &&
        entry.identity.startsWith('workspace-system/') &&
        isAuthoredWorkspacePath(entry.path)
      ) {
        workspaceIds.add(entry.identity);
      }
    }
  }
  const results: WorkspacePurposeView[] = [];
  for (const id of [...workspaceIds].sort(compare)) {
    const projected = projectWorkspaceFromState(handle, view, id);
    if (projected !== undefined) results.push(projected);
  }
  return freeze(results);
}

/**
 * Whether a workspace projection carries a genuine purpose, work-kind, or invalid-revision surface for `PositionBody`.
 * A bare placeholder (`__IA_PURPOSE_UNSET__`) with zero work kinds is omitted from `PositionBody` so freshly
 * initialized workspaces keep byte-identical `K0` and `PositionPacket` digests with v3.8.1 consumers until a genuine
 * purpose or `@work-kind` is authored (while `ia read` and `projectWorkspacePurpose` still report the placeholder).
 */
export function hasPurposeSurface(view: WorkspacePurposeView | undefined): view is WorkspacePurposeView {
  return (
    view !== undefined &&
    ((view.purpose !== undefined && !view.placeholder) ||
      view.workKinds.length > 0 ||
      view.retiredWorkKinds.length > 0 ||
      view.status === 'invalid-revision')
  );
}

/** Deterministic plain-text rendering of a `@work-kind` for `ia read` and `ia_read` (`locator.ts`). */
export function formatWorkKindBody(wk: WorkKindView): string {
  const baseStatus =
    wk.status === 'unknown'
      ? 'unknown (invalid workspace revision)'
      : wk.retired
        ? `retired (superseded by ${wk.supersededBy})`
        : 'active';
  const statusText = wk.scopeComplete ? baseStatus : `${baseStatus} ${SCOPE_ONLY_NOTE}`;
  const lines: string[] = [
    wk.transforms,
    ...(wk.answers === '' ? [] : [`answers: ${wk.answers}`]),
    `owner: ${wk.ownerWorkspace} (${wk.localId})`,
    `status: ${statusText}`,
  ];
  if (wk.supersedes !== undefined) lines.push(`supersedes: ${wk.supersedes}`);

  const readsParts = [
    ...(wk.knowledge.reads.length === 0 ? [] : [`words [${wk.knowledge.reads.join(', ')}]`]),
    ...(wk.knowledge.readRefs.length === 0 ? [] : [`refs [${wk.knowledge.readRefs.join(', ')}]`]),
    ...(wk.knowledge.readSources.length === 0 ? [] : [`sources [${wk.knowledge.readSources.join(', ')}]`]),
  ];
  const keepsParts = [
    ...(wk.knowledge.keeps.length === 0 ? [] : [`words [${wk.knowledge.keeps.join(', ')}]`]),
    ...(wk.knowledge.keepRefs.length === 0 ? [] : [`refs [${wk.knowledge.keepRefs.join(', ')}]`]),
    ...(wk.knowledge.keepSources.length === 0 ? [] : [`sources [${wk.knowledge.keepSources.join(', ')}]`]),
  ];
  lines.push(`reads: ${readsParts.length === 0 ? 'none' : readsParts.join('; ')}`);
  lines.push(`keeps: ${keepsParts.length === 0 ? 'none' : keepsParts.join('; ')}`);

  const deliveryText =
    wk.delivery.kind === 'words'
      ? `words [${wk.delivery.words.join(', ')}]`
      : `artifact ${wk.delivery.artifactType} (${wk.delivery.artifactSet})`;
  lines.push(`delivery: ${deliveryText}`);
  lines.push(`destination: ${wk.destination}`);
  lines.push(`acceptance: ${wk.acceptance}`);
  return lines.join('\n');
}

/** Deterministic plain-text rendering of an enriched `@workspace` for `ia read` and `ia_read` (`locator.ts`). */
export function formatWorkspacePurposeBody(node: Node, view: WorkspacePurposeView): string {
  const base = bodyOf(node);
  const statusLine = view.scopeComplete ? `status: ${view.status}` : `status: ${view.status} ${SCOPE_ONLY_NOTE}`;
  const lines: string[] = [...(base === '' ? [] : [base]), statusLine];
  if (view.purpose !== undefined) {
    lines.push(`purpose: ${view.placeholder ? `${view.purpose.says} (placeholder)` : view.purpose.says}`);
    if (view.purpose.selectWhen !== undefined) lines.push(`select-when: ${view.purpose.selectWhen}`);
    if (view.purpose.avoidWhen !== undefined) lines.push(`avoid-when: ${view.purpose.avoidWhen}`);
  }
  if (view.decides.length > 0) {
    lines.push('decides:');
    for (const item of view.decides) lines.push(`- ${item}`);
  }
  if (view.status === 'invalid-revision') {
    lines.push('work-kinds: withheld (invalid workspace revision; repair admission findings)');
    for (const finding of view.invalidFindings ?? []) {
      lines.push(`- ${finding.path}:${finding.line} ${finding.code}: ${finding.message}`);
    }
  } else if (view.workKinds.length > 0) {
    lines.push('work-kinds:');
    for (const wk of view.workKinds) {
      const deliveryText =
        wk.delivery.kind === 'words'
          ? `words [${wk.delivery.words.join(', ')}]`
          : `artifact ${wk.delivery.artifactType} (${wk.delivery.artifactSet})`;
      lines.push(`- ${wk.localId} (${wk.id}): ${wk.transforms} -> ${deliveryText} @ ${wk.destination}`);
    }
  }
  if (view.status !== 'invalid-revision' && view.retiredWorkKinds.length > 0) {
    lines.push('retired-work-kinds:');
    for (const wk of view.retiredWorkKinds) {
      lines.push(`- ${wk.localId} (${wk.id}) superseded by ${wk.supersededBy}`);
    }
  }
  return lines.join('\n');
}
