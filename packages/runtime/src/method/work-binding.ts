import { FLOOR_REGISTRATIONS, isArtifactSet } from '@inventarch/language';
import type { CompiledField, CompiledRecord, CompiledValue, EdgeReference } from '@inventarch/language';
import { reaches } from '@inventarch/graph';
import type { Node } from '@inventarch/graph';
import { sourceTree } from '@inventarch/db';
import type { MembershipRow, ReadHandle, UnadmittedRecord } from '@inventarch/db';
import { planBinding } from './bindings.js';
import type { Bindings } from './bindings.js';
import { MethodError } from './errors.js';
import { readLock } from './kits.js';
import { canonicalWorkspaceRoot, readWorkKindPin, revalidateWorkKindPin, writeWorkKindPin } from './pin.js';
import type { PinnedWorkKind, WorkKindPin } from './pin.js';
import { sameWorkspace } from './workspace-identity.js';

/**
 * Work-kind binding resolution, compatibility checking, orphan reporting, kit-aware sidecar parity comparison, and
 * format-4 seven-tuple pin activation (WIR-7A + WIR-7B: `#153`, `#154`, `#155`, Decision B Layers 3–4).
 *
 * `activateWorkKindBinding` is a library API strictly gated through per-workspace/per-work-kind Layer 3 fail-closed
 * admission checks, complete-scope proof (`IA-CORE-WORK-BINDING-SCOPE`), `#155` compatibility checks, derived kit
 * provenance & sidecar parity (`IA-CORE-BINDING-DIVERGENCE`), and format-4 `work-binding.json` seven-tuple pin
 * revalidation (`IA-CORE-RUN-MISMATCH`, `IA-CORE-REBIND-REQUIRED`, `IA-DB-STALE`).
 */
export const WORK_KIND_BINDING_ACTIVATION_ENABLED = true as const;

/** Lowercase kebab-case slug rule for `@work-kind` `owner.local-id` (and `<workspace>#<local-id>` shorthands). */
export const WORK_KIND_LOCAL_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const WORKSPACE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;
const HOST_MARKERS: ReadonlySet<string> = new Set(['claude', 'codex', 'antigravity', 'gemini', 'grok']);
const READ_ONLY_EFFECTS: ReadonlySet<string> = new Set(['read', 'observe', 'verify']);
const READ_ONLY_ARTIFACT_SETS: ReadonlySet<string> = new Set(['inquiry', 'evidence']);
const STORE_ARCHIVE_RE = /^(\.ia\/distributions\/store\/([0-9a-f]{64}))\/\.ia\/src\//;
const ADOPTED_KIT_RE = /^(\.ia\/(?:adopted|open)\/([a-z][a-z0-9-]*)\/([0-9a-f]{64}))\/\.ia\/src\//;

export type RuntimeHostKind = 'claude' | 'codex' | 'antigravity' | 'gemini' | 'grok';

/** Pure external workspace/host facts supplied for `#155` `serves.requires` checks (zero ambient I/O). */
export interface RuntimeWorkspaceFacts {
  readonly hasGitTree?: boolean;
  readonly host?: RuntimeHostKind;
}

export interface WorkKindShorthand {
  readonly workspace: string;
  readonly localId: string;
}

/** Display shorthand `<workspace>#<local-id>` for one workspace-owned `@work-kind`. */
export function formatWorkKindShorthand(workspaceName: string, localId: string): string {
  return `${workspaceName}#${localId}`;
}

/**
 * Parse a `<workspace>#<local-id>` shorthand. Accepts exactly one `#` separating a workspace name (ASCII letters,
 * digits and hyphens, normalized to lowercase like `@workspace` record identities) and a strict lowercase kebab-case
 * `local-id`; returns `null` for any other string.
 */
export function parseWorkKindShorthand(text: string): WorkKindShorthand | null {
  const hash = text.indexOf('#');
  if (hash <= 0 || text.indexOf('#', hash + 1) >= 0) return null;
  const rawWorkspace = text.slice(0, hash);
  const localId = text.slice(hash + 1);
  if (!WORKSPACE_NAME_PATTERN.test(rawWorkspace) || !WORK_KIND_LOCAL_ID_PATTERN.test(localId)) return null;
  return { workspace: rawWorkspace.toLowerCase(), localId };
}

export interface CapabilityServesSummary {
  readonly transforms: string | null;
  readonly reads: readonly string[];
  readonly readArtifactSets: readonly string[];
  readonly producesWords: readonly string[];
  readonly producesArtifactType: string | null;
  readonly producesArtifactSet: string | null;
  readonly requiresSystems: readonly string[];
  readonly requires: readonly string[];
}

export type WorkKindBindingStatus = 'bound' | 'unavailable' | 'conflict' | 'refused';
export type WorkKindCompatibility = 'compatible' | 'unchecked' | 'incompatible' | 'not-applicable';
/** Alias preserved for WIR-7A callers. */
export type WorkKindCompatibilityPreview = WorkKindCompatibility;

export interface WorkKindBindingFinding {
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

export interface WorkKindBindingPreview {
  readonly status: WorkKindBindingStatus;
  /** True only when complete scope, Layer 3 admission, ownership, multiplicity, and `#155` compatibility all pass. */
  readonly activationAllowed: boolean;
  readonly compatibility: WorkKindCompatibility;
  readonly workspaceIdentity: string;
  readonly workspaceName: string;
  readonly localId: string;
  readonly qualifiedId: string;
  readonly workKindIdentity: string;
  readonly workKindDigest: string | null;
  readonly bindingIdentity: string | null;
  readonly bindingDigest: string | null;
  readonly capabilityIdentity: string | null;
  readonly capabilityName: string | null;
  readonly capabilityDigest: string | null;
  readonly profileIdentity: string | null;
  readonly profileName: string | null;
  readonly profileDigest: string | null;
  readonly implementation: string | null;
  readonly serves: CapabilityServesSummary | null;
  readonly supersededBindings: readonly string[];
  readonly findings: readonly WorkKindBindingFinding[];
}

export interface OrphanWorkBinding {
  readonly bindingIdentity: string;
  readonly workspaceIdentity: string | null;
  readonly workspaceName: string | null;
  readonly workReference: string | null;
  readonly findings: readonly WorkKindBindingFinding[];
}

export interface ReadWorkKindBindingsOptions {
  readonly within: string;
  /** Optional `@workspace` identity or name to narrow the preview. */
  readonly workspace?: string;
  /** Pure workspace/host facts for `serves.requires` compatibility checks (`#155`). */
  readonly workspaceFacts?: RuntimeWorkspaceFacts;
}

export interface PreviewWorkKindBindingRequest {
  readonly within: string;
  /** Canonical `@work-kind` identity, record name, or `<workspace>#<local-id>` shorthand. */
  readonly workKind: string;
  /** Pure workspace/host facts for `serves.requires` compatibility checks (`#155`). */
  readonly workspaceFacts?: RuntimeWorkspaceFacts;
}

export interface ActivateWorkKindBindingRequest {
  readonly within: string;
  /** Canonical `@work-kind` identity, record name, or `<workspace>#<local-id>` shorthand. */
  readonly workKind: string;
  /** Pure workspace/host facts for `serves.requires` compatibility checks (`#155`). */
  readonly workspaceFacts?: RuntimeWorkspaceFacts;
  /**
   * Optional sidecar comparison guard: kit provenance is derived from the admitted capability + `handle.root`;
   * diverges/name-only/refused (or a forged mismatched `nativeKit`) fail with `IA-CORE-BINDING-DIVERGENCE`.
   */
  readonly sidecar?: {
    readonly bindings: Bindings | null;
    readonly entry: string;
    readonly activity: string;
    readonly workspaceRoot?: string | null;
    readonly nativeKit?: string | null;
  };
  /**
   * Optional format-4 seven-tuple pin persistence & revalidation anchor (`work-binding.json`).
   * `workspaceRoot` is verified against `handle.root` (`IA-CORE-RUN-MISMATCH`); `kitId`/`kitDigest` are derived from
   * the admitted capability and checked if supplied (`IA-CORE-BINDING-DIVERGENCE`).
   */
  readonly pin?: {
    readonly pinRoot: string;
    readonly workspaceRoot: string;
    readonly task?: string | null;
    readonly kitId?: string | null;
    readonly kitDigest?: string | null;
    /** Explicit `--rebind`: advances pin revision instead of refusing `IA-CORE-REBIND-REQUIRED` on drift. */
    readonly rebind?: boolean;
  };
}

export interface ActivatedWorkKindBinding {
  readonly preview: WorkKindBindingPreview;
  readonly pinnedWorkKind: PinnedWorkKind | null;
  readonly pin: WorkKindPin | null;
  readonly rebound: boolean;
}

export type SidecarParity =
  | 'match'
  | 'name-only'
  | 'native-only'
  | 'sidecar-only'
  | 'neither'
  | 'divergent'
  | 'refused';

export interface SidecarComparison {
  readonly parity: SidecarParity;
  readonly workKind: string;
  readonly activityKey: string;
  readonly native: {
    readonly status: WorkKindBindingStatus;
    readonly kit: string | null;
    readonly capability: string | null;
    readonly profile: string | null;
  };
  readonly sidecar: {
    readonly status: 'selected' | 'conflict' | 'none';
    readonly kit: string | null;
    readonly capability: string | null;
    readonly profile: string | null;
    readonly via: string | null;
  };
  readonly refusal?: { readonly code: 'IA-CORE-BINDING-DIVERGENCE'; readonly message: string };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const posix = (path: string): string => path.replaceAll('\\', '/');

function formatLocatedMessage(path: string, line: number, message: string): string {
  const pathPrefix = `${posix(path)}:`;
  return message.startsWith(pathPrefix) ? message : `${pathPrefix}${line}: ${message}`;
}

function fieldValues(record: CompiledRecord, section: string, key: string): readonly CompiledValue[] {
  const matched = record.sections
    .filter((s) => s.name === section)
    .flatMap((s) => s.fields)
    .filter((f): f is CompiledField => 'key' in f && f.key === key && f.when === undefined && f.fields === undefined);
  return matched.flatMap((f) => (f.value.kind === 'list' ? f.value.items : [f.value]));
}

function scalarText(record: CompiledRecord, section: string, key: string): string | null {
  const values = fieldValues(record, section, key);
  if (values.length !== 1) return null;
  const v = values[0]!;
  return 'text' in v ? v.text : null;
}

function idList(record: CompiledRecord, section: string, key: string): readonly string[] {
  return fieldValues(record, section, key).flatMap((v) => ('text' in v ? [v.text] : []));
}

function refValues(record: CompiledRecord, section: string, key: string): readonly EdgeReference[] {
  return fieldValues(record, section, key).flatMap((v): EdgeReference[] =>
    v.kind === 'ref' && v.fragment === undefined ? [{ kind: 'ref', discriminator: v.discriminator, name: v.name }] : [],
  );
}

function singleRef(record: CompiledRecord, section: string, key: string): EdgeReference | null {
  const refs = refValues(record, section, key);
  return refs.length === 1 ? refs[0]! : null;
}

function formatRefLabel(ref: EdgeReference | null): string | null {
  if (ref === null) return null;
  return ref.kind === 'ref' ? `@${ref.discriminator} ${ref.name}` : ref.identity;
}

/**
 * Read the optional `serves` section on an admitted `@capability`, or `null` when absent.
 * A `null` result tells binding readers to classify compatibility as `'unchecked'`.
 */
export function readCapabilityServes(record: CompiledRecord): CapabilityServesSummary | null {
  const servesSections = record.sections.filter((s) => s.name === 'serves');
  if (servesSections.length === 0) return null;
  const readArtifactSets = refValues(record, 'serves', 'read-artifact-sets').map((ref) =>
    ref.kind === 'ref' ? ref.name : ref.identity,
  );
  const producesArtifactSetRef = singleRef(record, 'serves', 'produces-artifact-set');
  const requiresSystems = refValues(record, 'serves', 'requires-systems').map((ref) =>
    ref.kind === 'ref' ? ref.name : ref.identity,
  );
  return Object.freeze({
    transforms: scalarText(record, 'serves', 'transforms'),
    reads: Object.freeze(idList(record, 'serves', 'reads')),
    readArtifactSets: Object.freeze(readArtifactSets),
    producesWords: Object.freeze(idList(record, 'serves', 'produces-words')),
    producesArtifactType: scalarText(record, 'serves', 'produces-artifact-type'),
    producesArtifactSet:
      producesArtifactSetRef === null
        ? null
        : producesArtifactSetRef.kind === 'ref'
          ? producesArtifactSetRef.name
          : producesArtifactSetRef.identity,
    requiresSystems: Object.freeze(requiresSystems),
    requires: Object.freeze(idList(record, 'serves', 'requires')),
  });
}

function resolveRefNode(
  handle: ReadHandle,
  within: string,
  ref: EdgeReference | null,
  expectedDiscriminator?: string,
): Node | null {
  if (ref === null) return null;
  if (expectedDiscriminator !== undefined && ref.kind === 'ref' && ref.discriminator !== expectedDiscriminator) {
    return null;
  }
  const resolution = handle.resolve(ref, { within });
  if (!resolution.ok) return null;
  const node = handle.get(resolution.identity, { within });
  if (!node) return null;
  if (expectedDiscriminator !== undefined && node.discriminator !== expectedDiscriminator) return null;
  return node;
}

function collectAuthoredRootsByWorkspace(handle: ReadHandle, within: string): ReadonlyMap<string, ReadonlySet<string>> {
  const authoredRootsByWorkspace = new Map<string, Set<string>>();
  for (const root of handle.roots({ within })) {
    if (root.placement !== 'authored') continue;
    let set = authoredRootsByWorkspace.get(root.workspace);
    if (!set) {
      set = new Set<string>();
      authoredRootsByWorkspace.set(root.workspace, set);
    }
    set.add(root.root);
  }
  return authoredRootsByWorkspace;
}

function declaredOwnersOfPath(
  rawPath: string,
  workspaces: readonly Node[],
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
): readonly Node[] {
  const path = posix(rawPath);
  const owners = new Map<string, Node>();
  for (const ws of workspaces) {
    if (posix(ws.source.path) === path) owners.set(ws.identity, ws);
  }

  let bestLen = -1;
  let best: Node[] = [];
  for (const ws of workspaces) {
    const roots = authoredRootsByWorkspace.get(ws.identity);
    if (!roots || roots.size === 0) continue;
    let wsBest = -1;
    for (const root of roots) {
      if (!reaches(root, path)) continue;
      const normLen = posix(root).replace(/\/+$/, '').length;
      if (normLen > wsBest) wsBest = normLen;
    }
    if (wsBest < 0) continue;
    if (wsBest > bestLen) {
      bestLen = wsBest;
      best = [ws];
    } else if (wsBest === bestLen) {
      best.push(ws);
    }
  }
  for (const ws of best) owners.set(ws.identity, ws);
  return [...owners.values()];
}

function owningWorkspacesOfPath(
  rawPath: string,
  workspaces: readonly Node[],
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
): readonly Node[] {
  const path = posix(rawPath);
  const owners = new Map<string, Node>();
  for (const ws of workspaces) {
    if (posix(ws.source.path) === path) owners.set(ws.identity, ws);
  }

  let bestLen = -1;
  let best: Node[] = [];
  for (const ws of workspaces) {
    const roots = authoredRootsByWorkspace.get(ws.identity);
    if (!roots || roots.size === 0) continue;
    let wsBest = -1;
    for (const root of roots) {
      if (!reaches(root, path)) continue;
      const normLen = posix(root).replace(/\/+$/, '').length;
      if (normLen > wsBest) wsBest = normLen;
    }
    if (wsBest < 0) continue;
    if (wsBest > bestLen) {
      bestLen = wsBest;
      best = [ws];
    } else if (wsBest === bestLen) {
      best.push(ws);
    }
  }
  for (const ws of best) owners.set(ws.identity, ws);
  if (best.length > 0) return [...owners.values()];

  const tree = sourceTree(path);
  for (const ws of workspaces) {
    const roots = authoredRootsByWorkspace.get(ws.identity);
    if ((!roots || roots.size === 0) && sourceTree(ws.source.path) === tree) {
      owners.set(ws.identity, ws);
    }
  }
  return [...owners.values()];
}

function pathOwnedByWorkspace(
  rawPath: string,
  ownerWsNode: Node,
  workspaces: readonly Node[],
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  return owningWorkspacesOfPath(rawPath, workspaces, authoredRootsByWorkspace).some(
    (ws) => ws.identity === ownerWsNode.identity,
  );
}

function inWorkspaceAuthoredClosure(
  node: Node,
  workspaceNode: Node,
  workspaces: readonly Node[],
  membershipById: ReadonlyMap<string, MembershipRow>,
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const row = membershipById.get(node.identity);
  if (!row || row.band !== 100) return false;
  const declaredRoots = authoredRootsByWorkspace.get(workspaceNode.identity);
  if (declaredRoots && declaredRoots.size > 0) return declaredRoots.has(row.root);
  return pathOwnedByWorkspace(node.source.path, workspaceNode, workspaces, authoredRootsByWorkspace);
}

function profileComposesCapability(
  handle: ReadHandle,
  within: string,
  profileNode: Node,
  capabilityIdentity: string,
): boolean {
  const refs = refValues(profileNode, 'composition', 'capabilities');
  for (const ref of refs) {
    const cap = resolveRefNode(handle, within, ref, 'capability');
    if (cap?.identity === capabilityIdentity) return true;
  }
  return false;
}

function composedSystemsOf(handle: ReadHandle, within: string, workspaceNode: Node): ReadonlySet<string> {
  const out = new Set<string>();
  for (const ref of refValues(workspaceNode, 'composition', 'systems')) {
    const sys = resolveRefNode(handle, within, ref, 'system');
    if (sys !== null) out.add(sys.name);
  }
  return out;
}

function allowedWordsForWorkspace(
  handle: ReadHandle,
  within: string,
  workspaceNode: Node,
  snapshotRecords: readonly Node[],
): ReadonlySet<string> {
  const composed = composedSystemsOf(handle, within, workspaceNode);
  const visibleIds = new Set(snapshotRecords.map((rec) => rec.identity));
  const allowed = new Set<string>();
  for (const floorReg of FLOOR_REGISTRATIONS) {
    if (visibleIds.has(`floor/contract/head/${floorReg.keyword}`)) {
      allowed.add(floorReg.keyword);
    }
  }
  for (const rec of snapshotRecords) {
    if (rec.discriminator !== 'system' || !composed.has(rec.name)) continue;
    for (const section of rec.sections) {
      if (section.name !== 'discriminators') continue;
      for (const item of section.fields) {
        const kw = 'key' in item ? item.key : item.item.kind === 'scalar' ? item.item.text : undefined;
        if (kw !== undefined) allowed.add(kw);
      }
    }
  }
  return allowed;
}

function isWorkspaceGoverned(
  handle: ReadHandle,
  within: string,
  workspaceNode: Node,
  workspaces: readonly Node[],
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
  snapshotRecords: readonly Node[],
): boolean {
  // 1. Incoming `governed-by @workspace` on this workspace.
  for (const edge of workspaceNode.edges) {
    if (edge.predicate === 'govern' && edge.direction === 'in') {
      const parent = resolveRefNode(handle, within, edge.reference, 'workspace');
      if (parent !== null && parent.identity !== workspaceNode.identity) return true;
    }
  }
  // 2. Outgoing `governs @workspace` stated on a parent workspace.
  for (const other of workspaces) {
    if (other.identity === workspaceNode.identity) continue;
    for (const edge of other.edges) {
      if (edge.predicate !== 'govern' || edge.direction !== 'out') continue;
      const child = resolveRefNode(handle, within, edge.reference, 'workspace');
      if (child?.identity === workspaceNode.identity) return true;
    }
  }
  // 3. Admitted `@mandate` scoping this workspace, or an unrestricted band-100 mandate belonging to this workspace's
  //    own longest-prefix authored root (or repository root outside any narrower child workspace's root).
  for (const rec of snapshotRecords) {
    if (rec.discriminator !== 'mandate') continue;
    const scopes = refValues(rec, 'authority', 'scope');
    if (scopes.length > 0) {
      for (const ref of scopes) {
        const ws = resolveRefNode(handle, within, ref, 'workspace');
        if (ws?.identity === workspaceNode.identity) return true;
      }
    } else if (
      rec.band === 100 &&
      fieldValues(rec, 'authority', 'covers').length === 0 &&
      sourceTree(rec.source.path) === sourceTree(workspaceNode.source.path)
    ) {
      const owners = declaredOwnersOfPath(rec.source.path, workspaces, authoredRootsByWorkspace);
      if (owners.length === 0 || owners.some((ws) => ws.identity === workspaceNode.identity)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Workspace-wide fail-closed admission findings: covers unreadable/parse-failed files (`word === undefined`), invalid
 * `@workspace`, and invalid `@mandate` records owned by `ownerWsNode`'s most specific authored root (so a single broken
 * binding or incompatible work-kind never blocks unrelated healthy work kinds in the workspace).
 */
function workspaceWideAdmissionFindingsFor(
  handle: ReadHandle,
  within: string,
  ownerWsNode: Node,
  workspaces: readonly Node[],
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
): readonly WorkKindBindingFinding[] {
  const relevantUnadmitted = handle.unadmitted.filter((u) => {
    if (u.band !== 100) return false;
    const owned =
      u.identity === ownerWsNode.identity ||
      pathOwnedByWorkspace(u.path, ownerWsNode, workspaces, authoredRootsByWorkspace);
    if (!owned) return false;
    if (u.word === undefined || u.word === 'workspace' || u.word === 'mandate') return true;
    // Syntax / whole-file parse errors (`IA-LANG-*`) in any work-kind or execution-binding file fail the workspace
    // closed so a broken replacement file can never leave an older binding silently active.
    if ((u.word === 'execution-binding' || u.word === 'work-kind') && u.finding.code.startsWith('IA-LANG-')) {
      return true;
    }
    // A work or malformed-kind execution-binding with neither targetWorkKind nor supersedesBinding cannot be safely
    // narrowed to one work kind (for example `kind "work and more"` or an unattributable missing-work binding).
    if (
      u.word === 'execution-binding' &&
      u.bindingKind !== 'entry' &&
      u.bindingKind !== 'operation' &&
      u.targetWorkKind === undefined &&
      u.supersedesBinding === undefined
    ) {
      return true;
    }
    return false;
  });
  const relevantReportErrors = handle.report.findings.filter(
    (f) => f.severity === 'error' && f.code === 'IA-COMP-WORK-KIND' && f.identity === ownerWsNode.identity,
  );
  if (relevantUnadmitted.length === 0 && relevantReportErrors.length === 0) return [];
  if (!handle.isCompleteScope(within)) {
    return [
      {
        code: 'IA-CORE-WORK-BINDING-ADMISSION',
        severity: 'error',
        message: `Workspace ${ownerWsNode.name} has unadmitted or invalid workspace, mandate, or unreadable source records.`,
      },
    ];
  }
  const findings: WorkKindBindingFinding[] = [];
  const seen = new Set<string>();
  for (const f of relevantReportErrors) {
    const msg = formatLocatedMessage(f.path, f.line, f.message);
    const key = `${f.code}\0${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ code: f.code, severity: 'error', message: msg });
  }
  for (const u of relevantUnadmitted) {
    const code = u.finding.code || 'IA-CORE-WORK-BINDING-ADMISSION';
    const msg = formatLocatedMessage(u.path, u.line, u.finding.message);
    const key = `${code}\0${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ code, severity: 'error', message: msg });
  }
  return findings;
}

/**
 * Per-work-kind targeted admission findings: matches unadmitted `@execution-binding` (`binding.kind work`) and
 * `@work-kind` records targeting or replacing THIS `@work-kind`.
 *
 * - Blocking errors refuse this work kind: any refused binding inside `ownerWsNode`'s folder targeting `wk`, any
 *   refused replacement (`supersedes`) targeting an attached binding on `wk` (even in the wrong folder, so an older
 *   binding never revives silently), and any refused `@work-kind` in `ownerWsNode`'s folder replacing `wk`.
 * - Advisory warnings surface without blocking activation: a stray non-superseding refused binding outside
 *   `ownerWsNode`'s folder that merely names `wk`.
 */
function workKindTargetedAdmissionFindingsFor(
  handle: ReadHandle,
  within: string,
  ownerWsNode: Node,
  wk: Node,
  attachedBindings: readonly ParsedWorkBinding[],
  workspaces: readonly Node[],
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
): { readonly errors: readonly WorkKindBindingFinding[]; readonly warnings: readonly WorkKindBindingFinding[] } {
  const attachedIds = new Set(attachedBindings.map((b) => b.node.identity));
  const attachedNames = new Set(attachedBindings.map((b) => b.node.name));
  const completeScope = handle.isCompleteScope(within);
  const matchingBlockingUnadmitted: UnadmittedRecord[] = [];
  const matchingWarningUnadmitted: UnadmittedRecord[] = [];

  for (const u of handle.unadmitted) {
    if (u.word === 'execution-binding') {
      const owned = pathOwnedByWorkspace(u.path, ownerWsNode, workspaces, authoredRootsByWorkspace);
      const supersedesAttached =
        u.supersedesBinding !== undefined &&
        (attachedIds.has(u.supersedesBinding) || attachedNames.has(u.supersedesBinding));
      if (supersedesAttached) {
        // Refuse when the failed replacement resides in this workspace's folder OR names this workspace (or names no
        // workspace); a typo residing in and naming another workspace must not revoke this workspace's healthy binding.
        const namesOtherWorkspace =
          !owned &&
          u.bindingWorkspace !== undefined &&
          u.bindingWorkspace !== ownerWsNode.name &&
          u.bindingWorkspace !== ownerWsNode.identity;
        if (namesOtherWorkspace) {
          matchingWarningUnadmitted.push(u);
        } else {
          matchingBlockingUnadmitted.push(u);
        }
        continue;
      }
      const targetsWk = u.targetWorkKind === wk.name || u.targetWorkKind === wk.identity;
      if (targetsWk) {
        if (owned) matchingBlockingUnadmitted.push(u);
        else matchingWarningUnadmitted.push(u);
      }
      continue;
    }
    if (u.word === 'work-kind') {
      if (u.identity === wk.identity) {
        matchingBlockingUnadmitted.push(u);
        continue;
      }
      const replacesWk = u.supersedesWorkKind === wk.name || u.supersedesWorkKind === wk.identity;
      if (replacesWk && pathOwnedByWorkspace(u.path, ownerWsNode, workspaces, authoredRootsByWorkspace)) {
        matchingBlockingUnadmitted.push(u);
      }
    }
  }

  const matchingReportErrors = handle.report.findings.filter(
    (f) =>
      f.severity === 'error' &&
      (f.code.startsWith('IA-COMP-WORK-BINDING') || f.code.startsWith('IA-COMP-WORK-COMPAT')) &&
      f.identity !== undefined &&
      attachedIds.has(f.identity),
  );

  const warnings: WorkKindBindingFinding[] = [];
  if (matchingWarningUnadmitted.length > 0) {
    if (!completeScope) {
      warnings.push({
        code: 'IA-CORE-WORK-BINDING-ADMISSION',
        severity: 'warning',
        message: `A refused external execution-binding outside ${ownerWsNode.name}'s authored roots names ${wk.name} without superseding its live binding.`,
      });
    } else {
      const seenWarn = new Set<string>();
      for (const u of matchingWarningUnadmitted) {
        const code = u.finding.code || 'IA-CORE-WORK-BINDING-ADMISSION';
        const msg = formatLocatedMessage(u.path, u.line, u.finding.message);
        const key = `${code}\0${msg}`;
        if (seenWarn.has(key)) continue;
        seenWarn.add(key);
        warnings.push({ code, severity: 'warning', message: msg });
      }
    }
  }

  if (matchingBlockingUnadmitted.length === 0 && matchingReportErrors.length === 0) {
    return { errors: [], warnings };
  }
  if (!completeScope) {
    return {
      errors: [
        {
          code: 'IA-CORE-WORK-BINDING-ADMISSION',
          severity: 'error',
          message: `Work-kind ${wk.name} has unadmitted or incompatible binding or replacement records.`,
        },
      ],
      warnings,
    };
  }
  const errors: WorkKindBindingFinding[] = [];
  const seen = new Set<string>();
  for (const f of matchingReportErrors) {
    const msg = formatLocatedMessage(f.path, f.line, f.message);
    const key = `${f.code}\0${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    errors.push({ code: f.code, severity: 'error', message: msg });
  }
  for (const u of matchingBlockingUnadmitted) {
    const code = u.finding.code || 'IA-CORE-WORK-BINDING-ADMISSION';
    const msg = formatLocatedMessage(u.path, u.line, u.finding.message);
    const key = `${code}\0${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    errors.push({ code, severity: 'error', message: msg });
  }
  return { errors, warnings };
}

function kitRootPrefixOfPath(rawPath: string): string | null {
  const path = posix(rawPath);
  const storeMatch = STORE_ARCHIVE_RE.exec(path);
  if (storeMatch !== null) return storeMatch[1]!;
  const adoptedMatch = ADOPTED_KIT_RE.exec(path);
  if (adoptedMatch !== null) return adoptedMatch[1]!;
  return null;
}

/**
 * Blocking compliance findings on the bound `@capability` itself (e.g., `IA-COMP-CAPABILITY-SERVES`, even when the
 * capability sits outside the workspace's own folder) or on its kit (`IA-COMP-KIT-RULE-CONFLICT`).
 */
function capabilityAndKitFindingsFor(
  handle: ReadHandle,
  within: string,
  capability: Node,
): readonly WorkKindBindingFinding[] {
  const capKitRoot = kitRootPrefixOfPath(capability.source.path);
  const errors = handle.report.findings.filter((f) => {
    if (f.severity !== 'error') return false;
    if (f.identity === capability.identity) return true;
    if (f.code === 'IA-COMP-KIT-RULE-CONFLICT' && capKitRoot !== null) {
      return posix(f.path).startsWith(`${capKitRoot}/`);
    }
    return false;
  });
  if (errors.length === 0) return [];
  if (!handle.isCompleteScope(within)) {
    return [
      {
        code: errors[0]!.code,
        severity: 'error',
        message: `Target capability ${capability.name} or its kit has blocking compliance errors.`,
      },
    ];
  }
  const findings: WorkKindBindingFinding[] = [];
  const seen = new Set<string>();
  for (const f of errors) {
    const msg = formatLocatedMessage(f.path, f.line, f.message);
    const key = `${f.code}\0${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ code: f.code, severity: 'error', message: msg });
  }
  return findings;
}

export interface CapabilityKitProvenance {
  readonly kitId: string | null;
  readonly kitDigest: string | null;
}

/**
 * Derive kit provenance (`kitId` and `kitDigest`) directly from an admitted `@capability`'s source path and the
 * workspace's `.ia/distributions.lock.json` (handling both direct `packages[]` rows and npm-package `entries[].kits[]`,
 * plus `.ia/adopted/<kit>/<hash>` and `.ia/open/<kit>/<hash>` mounts). Workspace-local band-100 capabilities always
 * yield `{ kitId: null, kitDigest: null }`.
 */
export function deriveCapabilityKitProvenance(
  capNode: Node | null,
  workspaceRoot?: string | null,
): CapabilityKitProvenance {
  if (!capNode || capNode.band === 100) return { kitId: null, kitDigest: null };
  const path = posix(capNode.source.path);
  const storeMatch = STORE_ARCHIVE_RE.exec(path);
  if (storeMatch !== null) {
    const archive = storeMatch[2]!;
    if (workspaceRoot) {
      try {
        const lock = readLock(workspaceRoot);
        for (const pkg of lock?.packages ?? []) {
          if (pkg.archive === archive) return { kitId: pkg.id, kitDigest: archive };
        }
        for (const entry of lock?.entries ?? []) {
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as {
            readonly kind?: unknown;
            readonly archive?: unknown;
            readonly id?: unknown;
            readonly kits?: unknown;
          };
          if (rec.archive === archive && typeof rec.id === 'string') return { kitId: rec.id, kitDigest: archive };
          if (rec.kind === 'package' && Array.isArray(rec.kits)) {
            for (const kit of rec.kits) {
              if (!kit || typeof kit !== 'object') continue;
              const nested = kit as { readonly archive?: unknown; readonly id?: unknown };
              if (nested.archive === archive && typeof nested.id === 'string') {
                return { kitId: nested.id, kitDigest: archive };
              }
            }
          }
        }
      } catch {
        return { kitId: null, kitDigest: archive };
      }
    }
    return { kitId: null, kitDigest: archive };
  }
  const adoptedMatch = ADOPTED_KIT_RE.exec(path);
  if (adoptedMatch !== null) return { kitId: adoptedMatch[2]!, kitDigest: adoptedMatch[3]! };
  return { kitId: null, kitDigest: null };
}

interface ParsedWorkBinding {
  readonly node: Node;
  readonly workspaceRef: EdgeReference | null;
  readonly workRef: EdgeReference | null;
  readonly targetRef: EdgeReference | null;
  readonly profileRef: EdgeReference | null;
  readonly implementation: string | null;
  readonly workspaceNode: Node | null;
  readonly workNode: Node | null;
  readonly targetNode: Node | null;
  readonly profileNode: Node | null;
  readonly supersedeTargets: readonly EdgeReference[];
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
 * Runtime compatibility check (`#155`) for a live work `@execution-binding` between `workKind` and `capability`.
 * Pure over the authorized `within` snapshot and explicit `facts`.
 */
function evaluateRuntimeCompatibility(
  handle: ReadHandle,
  within: string,
  ownerWorkspace: Node,
  workKind: Node,
  capability: Node,
  workspaces: readonly Node[],
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
  snapshotRecords: readonly Node[],
  facts?: RuntimeWorkspaceFacts,
): { readonly compatibility: WorkKindCompatibility; readonly findings: readonly WorkKindBindingFinding[] } {
  const serves = readCapabilityServes(capability);
  if (serves === null) {
    return {
      compatibility: 'unchecked',
      findings: [
        {
          code: 'IA-CORE-WORK-COMPAT-UNCHECKED',
          severity: 'warning',
          message: `Target capability ${capability.identity} declares no serves section; compatibility with @work-kind ${workKind.name} is unchecked.`,
        },
      ],
    };
  }

  const findings: WorkKindBindingFinding[] = [];
  const addErr = (message: string): void => {
    findings.push({ code: 'IA-CORE-WORK-COMPAT', severity: 'error', message });
  };

  // 1. Delivery compatibility (XOR words vs artifact-type + artifact-set).
  const wkWords = idList(workKind, 'delivery', 'words');
  const wkArtifactType = scalarText(workKind, 'delivery', 'artifact-type');
  const wkArtifactSet = resolveRefNode(handle, within, singleRef(workKind, 'delivery', 'artifact-set'), 'artifact-set');
  const capProducesWords = new Set(serves.producesWords);
  const capArtifactSet = resolveRefNode(
    handle,
    within,
    singleRef(capability, 'serves', 'produces-artifact-set'),
    'artifact-set',
  );

  if (wkWords.length > 0) {
    const missing = wkWords.filter((w) => !capProducesWords.has(w));
    if (capProducesWords.size === 0 || missing.length > 0) {
      addErr(
        `Capability ${capability.name} does not declare serves.produces-words covering ${workKind.name}'s delivery.words [${wkWords.join(', ')}] (missing: [${missing.join(', ')}]).`,
      );
    }
  } else if (wkArtifactType !== null && wkArtifactSet !== null) {
    if (
      serves.producesArtifactType !== wkArtifactType ||
      capArtifactSet === null ||
      capArtifactSet.identity !== wkArtifactSet.identity
    ) {
      addErr(
        `Capability ${capability.name} produces (${serves.producesArtifactType ?? 'none'}, ${capArtifactSet?.name ?? 'none'}), incompatible with ${workKind.name}'s delivery (${wkArtifactType}, ${wkArtifactSet.name}).`,
      );
    }
  }

  // 2. Knowledge availability (`serves.reads` in owner AllowedWords AND supplied by work-kind reads/read-refs).
  const allowedWords = allowedWordsForWorkspace(handle, within, ownerWorkspace, snapshotRecords);
  const wkReadWords = new Set(idList(workKind, 'knowledge', 'reads'));
  for (const ref of refValues(workKind, 'knowledge', 'read-refs')) {
    const target = resolveRefNode(handle, within, ref);
    if (target !== null) wkReadWords.add(target.discriminator);
  }
  for (const word of serves.reads) {
    if (!allowedWords.has(word)) {
      addErr(
        `Capability ${capability.name} (bound to @work-kind ${workKind.name}) reads word '${word}', not composed on workspace ${ownerWorkspace.name}.`,
      );
    } else if (!wkReadWords.has(word)) {
      addErr(
        `Capability ${capability.name} reads word '${word}', not supplied by ${workKind.name} knowledge.reads or read-refs.`,
      );
    }
  }
  for (const ref of refValues(capability, 'serves', 'read-artifact-sets')) {
    const setNode = resolveRefNode(handle, within, ref, 'artifact-set');
    if (setNode === null || !isArtifactSet(setNode.name)) {
      addErr(
        `Capability ${capability.name} (bound to @work-kind ${workKind.name}) reads an unavailable or non-floor artifact-set.`,
      );
    }
  }

  // 3. Required systems composed on owner workspace.
  const composed = composedSystemsOf(handle, within, ownerWorkspace);
  for (const ref of refValues(capability, 'serves', 'requires-systems')) {
    const sys = resolveRefNode(handle, within, ref, 'system');
    if (sys === null || !composed.has(sys.name)) {
      const label = sys?.name ?? (ref.kind === 'ref' ? ref.name : ref.identity);
      addErr(
        `Capability ${capability.name} (bound to @work-kind ${workKind.name}) requires system '${label}', not composed on workspace ${ownerWorkspace.name}.`,
      );
    }
  }

  // 4. `serves.requires` against graph state (`governed`) and explicit pure `RuntimeWorkspaceFacts` (`hasGitTree`, `host`).
  if (serves.requires.includes('git-tree') && serves.requires.includes('no-git-tree')) {
    addErr(
      `Capability ${capability.name} (bound to @work-kind ${workKind.name}) declares contradictory git-tree and no-git-tree requirements.`,
    );
  }
  if (
    serves.requires.includes('governed') &&
    !isWorkspaceGoverned(handle, within, ownerWorkspace, workspaces, authoredRootsByWorkspace, snapshotRecords)
  ) {
    addErr(
      `Capability ${capability.name} (bound to @work-kind ${workKind.name}) requires a governed workspace, but ${ownerWorkspace.name} has no admitted mandate or governing parent.`,
    );
  }
  if (serves.requires.includes('git-tree')) {
    if (facts?.hasGitTree === undefined) {
      findings.push({
        code: 'IA-CORE-NOT-EVALUATED',
        severity: 'warning',
        message: `Capability ${capability.name} (bound to @work-kind ${workKind.name}) requires 'git-tree', but workspaceFacts.hasGitTree was not supplied.`,
      });
    } else if (!facts.hasGitTree) {
      addErr(
        `Capability ${capability.name} (bound to @work-kind ${workKind.name}) requires a git-tree workspace, which ${ownerWorkspace.name} does not satisfy.`,
      );
    }
  }
  if (serves.requires.includes('no-git-tree')) {
    if (facts?.hasGitTree === undefined) {
      findings.push({
        code: 'IA-CORE-NOT-EVALUATED',
        severity: 'warning',
        message: `Capability ${capability.name} (bound to @work-kind ${workKind.name}) requires 'no-git-tree', but workspaceFacts.hasGitTree was not supplied.`,
      });
    } else if (facts.hasGitTree) {
      addErr(
        `Capability ${capability.name} (bound to @work-kind ${workKind.name}) requires a no-git-tree workspace, but workspaceFacts.hasGitTree is true.`,
      );
    }
  }
  const hostReqs = serves.requires.filter((r) => HOST_MARKERS.has(r));
  if (hostReqs.length > 0) {
    if (facts?.host === undefined) {
      findings.push({
        code: 'IA-CORE-NOT-EVALUATED',
        severity: 'warning',
        message: `Capability ${capability.name} (bound to @work-kind ${workKind.name}) requires host in [${hostReqs.join(', ')}], but workspaceFacts.host was not supplied.`,
      });
    } else if (!hostReqs.includes(facts.host)) {
      addErr(
        `Capability ${capability.name} (bound to @work-kind ${workKind.name}) requires host in [${hostReqs.join(', ')}], incompatible with host '${facts.host}'.`,
      );
    }
  }

  // 5. Read-only capability (empty effects or only read/observe/verify) vs mutating work-kind effect fit.
  const capEffects = idList(capability, 'execution', 'effects');
  const isReadOnlyCap = capEffects.length === 0 || capEffects.every((e) => READ_ONLY_EFFECTS.has(e));
  if (isReadOnlyCap) {
    const hasMutatingKeeps =
      idList(workKind, 'knowledge', 'keeps').length > 0 ||
      refValues(workKind, 'knowledge', 'keep-refs').length > 0 ||
      idList(workKind, 'knowledge', 'keep-sources').length > 0;
    const isReadOnlyArtifact =
      wkWords.length === 0 && wkArtifactSet !== null && READ_ONLY_ARTIFACT_SETS.has(wkArtifactSet.name);
    if (hasMutatingKeeps || !isReadOnlyArtifact) {
      const effectLabel = capEffects.length === 0 ? 'none (empty effects)' : `[${capEffects.join(', ')}]`;
      addErr(
        `Read-only capability ${capability.name} (effects ${effectLabel}) cannot serve mutating work-kind ${workKind.name}.`,
      );
    }
  }

  const incompatible = findings.some((f) => f.severity === 'error');
  return { compatibility: incompatible ? 'incompatible' : 'compatible', findings };
}

/**
 * Guard verifying that a resolved `WorkKindBindingPreview` satisfies WIR-7B's activation gate: live work-kind
 * activation is permitted ONLY when complete scope, admission, ownership, multiplicity, and `#155` compatibility pass.
 */
export function assertWorkKindActivationAllowed(
  preview: WorkKindBindingPreview | null,
): asserts preview is WorkKindBindingPreview {
  if (!WORK_KIND_BINDING_ACTIVATION_ENABLED) {
    throw new MethodError(
      'Live capability activation from @execution-binding (binding.kind work) is gated off.',
      'IA-CORE-WORK-BINDING-GATED',
    );
  }
  if (preview === null) {
    throw new MethodError(
      'Work-kind binding cannot activate: no matching visible @work-kind was found.',
      'IA-CORE-WORK-BINDING-UNAVAILABLE',
    );
  }
  if (preview.compatibility === 'incompatible') {
    const detail = preview.findings.find((f) => f.severity === 'error')?.message ?? 'incompatible capability serves';
    throw new MethodError(
      `Work-kind binding for ${preview.qualifiedId} failed compatibility checks: ${detail}`,
      'IA-CORE-WORK-COMPAT',
      { key: preview.qualifiedId },
    );
  }
  if (preview.status !== 'bound' || !preview.activationAllowed) {
    const first = preview.findings.find((f) => f.severity === 'error');
    throw new MethodError(
      first?.message ?? `Work-kind binding for ${preview.qualifiedId} is ${preview.status} and cannot activate.`,
      first?.code ?? 'IA-CORE-WORK-BINDING-REFUSED',
      { key: preview.qualifiedId },
    );
  }
}

function matchesWorkspaceFilter(ws: Node, filter: string): boolean {
  return ws.identity === filter || ws.name === filter.toLowerCase();
}

function readOrphanWorkBindingsWithOwners(
  handle: ReadHandle,
  options: ReadWorkKindBindingsOptions,
): readonly { readonly orphan: OrphanWorkBinding; readonly pathOwners: readonly Node[]; readonly band: number }[] {
  const { within } = options;
  const snapshot = handle.snapshot({ within });
  const completeScope = handle.isCompleteScope(within);
  const authoredRootsByWorkspace = collectAuthoredRootsByWorkspace(handle, within);
  const workspaces = snapshot.records.filter((n) => n.discriminator === 'workspace' && n.system === 'workspace-system');
  const rawWorkBindings = snapshot.records
    .filter(
      (node) =>
        node.band === 100 &&
        node.discriminator === 'execution-binding' &&
        scalarText(node, 'binding', 'kind') === 'work',
    )
    .sort((a, b) => compare(a.identity, b.identity));

  const results: { readonly orphan: OrphanWorkBinding; readonly pathOwners: readonly Node[]; readonly band: number }[] =
    [];
  const seenIds = new Set<string>();
  for (const node of rawWorkBindings) {
    const workRef = singleRef(node, 'binding', 'work');
    const workNode = resolveRefNode(handle, within, workRef, 'work-kind');
    if (workNode && workNode.system === 'workspace-system') continue;
    if (!completeScope && workRef !== null) continue;

    // Attribute by the binding file's owning workspace folder(s) so a broken record in `sibling-ws` naming `demo-ws`
    // stays on `sibling-ws`, a shared root belongs to every declarer equally, and a file outside all workspace roots
    // keeps `workspaceIdentity: null`.
    const pathOwners = owningWorkspacesOfPath(node.source.path, workspaces, authoredRootsByWorkspace);
    let matchedOwner: Node | null = null;
    if (options.workspace !== undefined) {
      matchedOwner = pathOwners.find((ws) => matchesWorkspaceFilter(ws, options.workspace!)) ?? null;
      if (matchedOwner === null) continue;
    }
    const inferredWorkspace = matchedOwner ?? (pathOwners.length === 1 ? pathOwners[0]! : null);

    const workLabel = formatRefLabel(workRef);
    const message =
      workRef === null
        ? `${node.identity} (binding.kind work) is missing binding.work referencing an admitted @work-kind.`
        : `${node.identity} names binding.work ${workLabel}, which does not resolve to an admitted @work-kind.`;
    seenIds.add(node.identity);
    results.push({
      band: node.band,
      pathOwners,
      orphan: Object.freeze({
        bindingIdentity: node.identity,
        workspaceIdentity: inferredWorkspace?.identity ?? null,
        workspaceName: inferredWorkspace?.name ?? null,
        workReference: workLabel,
        findings: Object.freeze<WorkKindBindingFinding[]>([
          { code: 'IA-CORE-WORK-BINDING-TARGET', severity: 'error', message },
        ]),
      }),
    });
  }

  // On complete scopes, also surface work bindings excluded at DB admission because `binding.work` was missing or
  // unresolved (`IA-COMP-WORK-BINDING` `missing-work`, absent `targetWorkKind`, or target not in admitted work kinds),
  // so parity and callers never miss orphan work bindings that admission already removed from the graph.
  if (completeScope) {
    const admittedWorkKinds = new Set<string>();
    for (const r of snapshot.records) {
      if (r.discriminator === 'work-kind' && r.system === 'workspace-system') {
        admittedWorkKinds.add(r.identity);
        admittedWorkKinds.add(r.name);
      }
    }
    for (const u of handle.unadmitted) {
      if (u.band !== 100 || u.word !== 'execution-binding' || u.bindingKind !== 'work') continue;
      const isMissingOrUnresolvedWork =
        u.finding.code === 'IA-COMP-WORK-BINDING' &&
        (u.targetWorkKind === undefined ||
          !admittedWorkKinds.has(u.targetWorkKind) ||
          u.finding.message.includes('missing-work:'));
      if (!isMissingOrUnresolvedWork) continue;
      const bindingIdentity = u.identity ?? `${posix(u.path)}:${u.line}`;
      if (seenIds.has(bindingIdentity)) continue;
      seenIds.add(bindingIdentity);

      const pathOwners = owningWorkspacesOfPath(u.path, workspaces, authoredRootsByWorkspace);
      let matchedOwner: Node | null = null;
      if (options.workspace !== undefined) {
        matchedOwner = pathOwners.find((ws) => matchesWorkspaceFilter(ws, options.workspace!)) ?? null;
        if (matchedOwner === null) continue;
      }
      const inferredWorkspace = matchedOwner ?? (pathOwners.length === 1 ? pathOwners[0]! : null);
      const workLabel = u.targetWorkKind === undefined ? null : `@work-kind ${u.targetWorkKind}`;
      results.push({
        band: u.band,
        pathOwners,
        orphan: Object.freeze({
          bindingIdentity,
          workspaceIdentity: inferredWorkspace?.identity ?? null,
          workspaceName: inferredWorkspace?.name ?? null,
          workReference: workLabel,
          findings: Object.freeze<WorkKindBindingFinding[]>([
            {
              code: u.finding.code || 'IA-CORE-WORK-BINDING-TARGET',
              severity: 'error',
              message: formatLocatedMessage(u.path, u.line, u.finding.message),
            },
          ]),
        }),
      });
    }
  }

  return results.sort((a, b) => compare(a.orphan.bindingIdentity, b.orphan.bindingIdentity));
}

/**
 * Report admitted `@execution-binding` (`binding.kind work`) records whose `binding.work` field is missing or does not
 * resolve to an admitted `workspace-system` `@work-kind` within `options.within`, so invalid bindings never disappear
 * silently as `unavailable`.
 */
export function readOrphanWorkBindings(
  handle: ReadHandle,
  options: ReadWorkKindBindingsOptions,
): readonly OrphanWorkBinding[] {
  return Object.freeze(readOrphanWorkBindingsWithOwners(handle, options).map((entry) => entry.orphan));
}

/**
 * Read live band-100 `@execution-binding` (`binding.kind work`) bindings for all live admitted `@work-kind` records
 * visible within `options.within`, evaluating workspace-wide & per-work-kind fail-closed admission, complete-scope
 * proof, explicit supersession (including across same-owner work-kind replacement chains), owner parity, band-100
 * closure, capability/kit compliance errors, and `#155` compatibility.
 */
export function readWorkKindBindings(
  handle: ReadHandle,
  options: ReadWorkKindBindingsOptions,
): readonly WorkKindBindingPreview[] {
  const { within } = options;
  const snapshot = handle.snapshot({ within });
  const membershipById = new Map<string, MembershipRow>(snapshot.membership.map((row) => [row.identity, row]));
  const authoredRootsByWorkspace = collectAuthoredRootsByWorkspace(handle, within);
  const completeScope = handle.isCompleteScope(within);
  const workspaces = snapshot.records.filter((n) => n.discriminator === 'workspace' && n.system === 'workspace-system');

  const allWorkKinds = snapshot.records
    .filter((node) => node.discriminator === 'work-kind' && node.system === 'workspace-system')
    .sort((a, b) => compare(a.identity, b.identity));

  // Identify superseded (retired) @work-kind records with same-owner + closure parity.
  const retiredWorkKinds = new Set<string>();
  const workKindSupersedes = new Map<string, string[]>();
  for (const wk of allWorkKinds) {
    const wkOwner = resolveRefNode(handle, within, singleRef(wk, 'owner', 'workspace'), 'workspace');
    if (!wkOwner || !inWorkspaceAuthoredClosure(wk, wkOwner, workspaces, membershipById, authoredRootsByWorkspace))
      continue;
    for (const edge of wk.edges) {
      if (edge.predicate !== 'supersede') continue;
      const target = resolveRefNode(handle, within, edge.reference, 'work-kind');
      if (!target || target.system !== 'workspace-system' || target.identity === wk.identity) continue;
      const targetOwner = resolveRefNode(handle, within, singleRef(target, 'owner', 'workspace'), 'workspace');
      if (targetOwner && targetOwner.identity === wkOwner.identity) {
        retiredWorkKinds.add(target.identity);
        const list = workKindSupersedes.get(wk.identity) ?? [];
        list.push(target.identity);
        workKindSupersedes.set(wk.identity, list);
      }
    }
  }

  // Only band-100 workspace-authored work bindings are live in consumer workspaces (installed non-100 example
  // bindings are non-live).
  const rawWorkBindings = snapshot.records
    .filter(
      (node) =>
        node.band === 100 &&
        node.discriminator === 'execution-binding' &&
        scalarText(node, 'binding', 'kind') === 'work',
    )
    .sort((a, b) => compare(a.identity, b.identity));

  const parsedBindings: ParsedWorkBinding[] = rawWorkBindings.map((node) => {
    const workspaceRef = singleRef(node, 'binding', 'workspace');
    const workRef = singleRef(node, 'binding', 'work');
    const targetRef = singleRef(node, 'binding', 'target');
    const profileRef = singleRef(node, 'binding', 'profile');
    return {
      node,
      workspaceRef,
      workRef,
      targetRef,
      profileRef,
      implementation: scalarText(node, 'binding', 'implementation'),
      workspaceNode: resolveRefNode(handle, within, workspaceRef, 'workspace'),
      workNode: resolveRefNode(handle, within, workRef, 'work-kind'),
      targetNode: resolveRefNode(handle, within, targetRef, 'capability'),
      profileNode: resolveRefNode(handle, within, profileRef, 'agent-profile'),
      supersedeTargets: node.edges.filter((e) => e.predicate === 'supersede').map((e) => e.reference),
    };
  });
  const bindingById = new Map<string, ParsedWorkBinding>(parsedBindings.map((b) => [b.node.identity, b]));

  const supersedesEdge = new Map<string, string>();
  const supersededBy = new Map<string, string[]>();
  const supersedeErrorsByBinding = new Map<string, WorkKindBindingFinding[]>();
  const addBindingError = (bindingId: string, finding: WorkKindBindingFinding): void => {
    const list = supersedeErrorsByBinding.get(bindingId) ?? [];
    list.push(finding);
    supersedeErrorsByBinding.set(bindingId, list);
  };

  for (const b of parsedBindings) {
    if (b.supersedeTargets.length === 0) continue;
    if (b.supersedeTargets.length > 1) {
      addBindingError(b.node.identity, {
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        severity: 'error',
        message: `${b.node.identity} supersedes more than one execution-binding.`,
      });
      continue;
    }
    const ref = b.supersedeTargets[0]!;
    const olderNode = resolveRefNode(handle, within, ref, 'execution-binding');
    const older = olderNode ? bindingById.get(olderNode.identity) : undefined;
    if (!older) {
      addBindingError(b.node.identity, {
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        severity: 'error',
        message: `${b.node.identity} supersedes an unavailable or non-work execution-binding.`,
      });
      continue;
    }
    if (older.node.identity === b.node.identity) {
      addBindingError(b.node.identity, {
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        severity: 'error',
        message: `${b.node.identity} cannot supersede itself.`,
      });
      continue;
    }
    const sameWorkspace =
      b.workspaceNode !== null &&
      older.workspaceNode !== null &&
      b.workspaceNode.identity === older.workspaceNode.identity;
    const compatibleWorkKind =
      b.workNode !== null &&
      older.workNode !== null &&
      workKindReplaces(b.workNode.identity, older.workNode.identity, workKindSupersedes);
    if (!sameWorkspace || !compatibleWorkKind) {
      const err: WorkKindBindingFinding = {
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        severity: 'error',
        message: `${b.node.identity} can only supersede an execution-binding for the same workspace and either the same @work-kind or a @work-kind it replaces.`,
      };
      addBindingError(b.node.identity, err);
      // When a superseding binding's `work` does not resolve, it is not attached to `older`'s work kind; attach the
      // error to `older` as well ONLY when the superseding binding names the same workspace as `older` (or no
      // resolved workspace), so a typo in another workspace never revokes `older`'s healthy binding.
      if (
        (!b.workNode || b.workNode.system !== 'workspace-system') &&
        (!b.workspaceNode || !older.workspaceNode || b.workspaceNode.identity === older.workspaceNode.identity)
      ) {
        addBindingError(older.node.identity, err);
      }
      continue;
    }
    supersedesEdge.set(b.node.identity, older.node.identity);
    const list = supersededBy.get(older.node.identity) ?? [];
    list.push(b.node.identity);
    supersededBy.set(older.node.identity, list);
  }

  for (const [olderId, newcomers] of supersededBy.entries()) {
    if (newcomers.length > 1) {
      for (const id of newcomers)
        addBindingError(id, {
          code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
          severity: 'error',
          message: `Branching supersession: multiple bindings supersede ${olderId}.`,
        });
    }
  }
  for (const b of parsedBindings) {
    const visited = new Set<string>([b.node.identity]);
    let cur = supersedesEdge.get(b.node.identity);
    while (cur !== undefined) {
      if (visited.has(cur)) {
        addBindingError(b.node.identity, {
          code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
          severity: 'error',
          message: `Cyclic supersession detected on ${b.node.identity}.`,
        });
        break;
      }
      visited.add(cur);
      cur = supersedesEdge.get(cur);
    }
  }

  const cleanlySuperseded = new Set<string>();
  for (const [olderId, newcomers] of supersededBy.entries()) {
    if (newcomers.length === 1 && !supersedeErrorsByBinding.has(newcomers[0]!)) {
      cleanlySuperseded.add(olderId);
    }
  }

  const bindingsByWorkKind = new Map<string, ParsedWorkBinding[]>();
  for (const b of parsedBindings) {
    if (!b.workNode || b.workNode.system !== 'workspace-system') continue;
    const list = bindingsByWorkKind.get(b.workNode.identity) ?? [];
    list.push(b);
    bindingsByWorkKind.set(b.workNode.identity, list);
  }

  const workspaceAdmissionCache = new Map<string, readonly WorkKindBindingFinding[]>();
  const workspaceWideFindingsFor = (wsNode: Node): readonly WorkKindBindingFinding[] => {
    let cached = workspaceAdmissionCache.get(wsNode.identity);
    if (!cached) {
      cached = workspaceWideAdmissionFindingsFor(handle, within, wsNode, workspaces, authoredRootsByWorkspace);
      workspaceAdmissionCache.set(wsNode.identity, cached);
    }
    return cached;
  };

  const previews: WorkKindBindingPreview[] = [];
  for (const wk of allWorkKinds) {
    const ownerWsRef = singleRef(wk, 'owner', 'workspace');
    const ownerWsNode = resolveRefNode(handle, within, ownerWsRef, 'workspace');
    if (!ownerWsNode) continue;
    if (options.workspace !== undefined && !matchesWorkspaceFilter(ownerWsNode, options.workspace)) {
      continue;
    }

    const localId = scalarText(wk, 'owner', 'local-id') ?? wk.name;
    const qualifiedId = formatWorkKindShorthand(ownerWsNode.name, localId);
    const attached = bindingsByWorkKind.get(wk.identity) ?? [];
    const liveAttached = attached.filter((b) => !cleanlySuperseded.has(b.node.identity));

    if (retiredWorkKinds.has(wk.identity)) {
      if (liveAttached.length === 0) continue;
      previews.push(
        Object.freeze({
          status: 'refused',
          activationAllowed: false,
          compatibility: 'not-applicable',
          workspaceIdentity: ownerWsNode.identity,
          workspaceName: ownerWsNode.name,
          localId,
          qualifiedId,
          workKindIdentity: wk.identity,
          workKindDigest: wk.digest ?? null,
          bindingIdentity: liveAttached[0]!.node.identity,
          bindingDigest: liveAttached[0]!.node.digest ?? null,
          capabilityIdentity: liveAttached[0]!.targetNode?.identity ?? null,
          capabilityName: liveAttached[0]!.targetNode?.name ?? null,
          capabilityDigest: liveAttached[0]!.targetNode?.digest ?? null,
          profileIdentity: liveAttached[0]!.profileNode?.identity ?? null,
          profileName: liveAttached[0]!.profileNode?.name ?? null,
          profileDigest: liveAttached[0]!.profileNode?.digest ?? null,
          implementation: liveAttached[0]!.implementation,
          serves: null,
          supersededBindings: Object.freeze(
            attached.filter((b) => cleanlySuperseded.has(b.node.identity)).map((b) => b.node.identity),
          ),
          findings: Object.freeze<WorkKindBindingFinding[]>([
            {
              code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
              severity: 'error',
              message: `Live execution-binding ${liveAttached[0]!.node.identity} targets retired @work-kind ${wk.identity}; author a binding for the replacement @work-kind that supersedes it, or remove it.`,
            },
          ]),
        }),
      );
      continue;
    }

    const supersededIds = attached
      .filter((b) => cleanlySuperseded.has(b.node.identity))
      .map((b) => b.node.identity)
      .sort(compare);

    // Fail closed on workspace-wide unreadable/workspace/mandate errors AND per-work-kind targeted admission errors
    // (never letting one broken binding refuse unrelated work kinds; stray external non-superseding bindings warn).
    const workspaceErrors = workspaceWideFindingsFor(ownerWsNode);
    const { errors: targetedErrors, warnings: targetedWarnings } = workKindTargetedAdmissionFindingsFor(
      handle,
      within,
      ownerWsNode,
      wk,
      attached,
      workspaces,
      authoredRootsByWorkspace,
    );
    if (workspaceErrors.length > 0 || targetedErrors.length > 0) {
      previews.push(
        Object.freeze({
          status: 'refused',
          activationAllowed: false,
          compatibility: 'not-applicable',
          workspaceIdentity: ownerWsNode.identity,
          workspaceName: ownerWsNode.name,
          localId,
          qualifiedId,
          workKindIdentity: wk.identity,
          workKindDigest: wk.digest ?? null,
          bindingIdentity: null,
          bindingDigest: null,
          capabilityIdentity: null,
          capabilityName: null,
          capabilityDigest: null,
          profileIdentity: null,
          profileName: null,
          profileDigest: null,
          implementation: null,
          serves: null,
          supersededBindings: Object.freeze(supersededIds),
          findings: Object.freeze<WorkKindBindingFinding[]>([
            ...workspaceErrors,
            ...targetedErrors,
            ...targetedWarnings,
          ]),
        }),
      );
      continue;
    }

    if (liveAttached.length === 0) {
      if (!completeScope) {
        previews.push(
          Object.freeze({
            status: 'refused',
            activationAllowed: false,
            compatibility: 'not-applicable',
            workspaceIdentity: ownerWsNode.identity,
            workspaceName: ownerWsNode.name,
            localId,
            qualifiedId,
            workKindIdentity: wk.identity,
            workKindDigest: wk.digest ?? null,
            bindingIdentity: null,
            bindingDigest: null,
            capabilityIdentity: null,
            capabilityName: null,
            capabilityDigest: null,
            profileIdentity: null,
            profileName: null,
            profileDigest: null,
            implementation: null,
            serves: null,
            supersededBindings: Object.freeze(supersededIds),
            findings: Object.freeze<WorkKindBindingFinding[]>([
              {
                code: 'IA-CORE-WORK-BINDING-SCOPE',
                severity: 'error',
                message: `Binding state for ${qualifiedId} cannot be proven in a narrowed scope; query a complete scope to verify binding presence, supersession, and uniqueness.`,
              },
            ]),
          }),
        );
        continue;
      }
      previews.push(
        Object.freeze({
          status: 'unavailable',
          activationAllowed: false,
          compatibility: 'not-applicable',
          workspaceIdentity: ownerWsNode.identity,
          workspaceName: ownerWsNode.name,
          localId,
          qualifiedId,
          workKindIdentity: wk.identity,
          workKindDigest: wk.digest ?? null,
          bindingIdentity: null,
          bindingDigest: null,
          capabilityIdentity: null,
          capabilityName: null,
          capabilityDigest: null,
          profileIdentity: null,
          profileName: null,
          profileDigest: null,
          implementation: null,
          serves: null,
          supersededBindings: Object.freeze(supersededIds),
          findings: Object.freeze([...targetedWarnings]),
        }),
      );
      continue;
    }

    const findings: WorkKindBindingFinding[] = [...targetedWarnings];
    for (const b of liveAttached) {
      const supErrs = supersedeErrorsByBinding.get(b.node.identity);
      if (supErrs) findings.push(...supErrs);
    }

    if (liveAttached.length > 1) {
      findings.push({
        code: 'IA-CORE-WORK-BINDING-DUPLICATE',
        severity: 'error',
        message: `${qualifiedId} has ${liveAttached.length} live work bindings (${liveAttached.map((b) => b.node.identity).join(', ')}); supersede prior bindings so at most one is live.`,
      });
      previews.push(
        Object.freeze({
          status: 'conflict',
          activationAllowed: false,
          compatibility: 'not-applicable',
          workspaceIdentity: ownerWsNode.identity,
          workspaceName: ownerWsNode.name,
          localId,
          qualifiedId,
          workKindIdentity: wk.identity,
          workKindDigest: wk.digest ?? null,
          bindingIdentity: null,
          bindingDigest: null,
          capabilityIdentity: null,
          capabilityName: null,
          capabilityDigest: null,
          profileIdentity: null,
          profileName: null,
          profileDigest: null,
          implementation: null,
          serves: null,
          supersededBindings: Object.freeze(supersededIds),
          findings: Object.freeze(findings),
        }),
      );
      continue;
    }

    const active = liveAttached[0]!;
    if (!active.workspaceNode) {
      findings.push({
        code: 'IA-CORE-WORK-BINDING-OWNER',
        severity: 'error',
        message: `${active.node.identity} is missing an admitted binding.workspace reference.`,
      });
    } else if (active.workspaceNode.identity !== ownerWsNode.identity) {
      findings.push({
        code: 'IA-CORE-WORK-BINDING-OWNER',
        severity: 'error',
        message: `${active.node.identity} names workspace ${active.workspaceNode.identity}, which does not match ${wk.identity}'s owner ${ownerWsNode.identity}.`,
      });
    } else if (
      !inWorkspaceAuthoredClosure(active.node, ownerWsNode, workspaces, membershipById, authoredRootsByWorkspace) ||
      !inWorkspaceAuthoredClosure(wk, ownerWsNode, workspaces, membershipById, authoredRootsByWorkspace)
    ) {
      const ownerRoots = authoredRootsByWorkspace.get(ownerWsNode.identity);
      const bareHint =
        (!ownerRoots || ownerRoots.size === 0) && authoredRootsByWorkspace.size > 0
          ? ` Declare composition.sources on @workspace ${ownerWsNode.name} so its authored root is unambiguous.`
          : '';
      findings.push({
        code: 'IA-CORE-WORK-BINDING-OWNER',
        severity: 'error',
        message: `${active.node.identity} and ${wk.identity} must both reside at band 100 in ${ownerWsNode.identity}'s authored closure.${bareHint}`,
      });
    }

    if (!active.targetNode) {
      findings.push({
        code: 'IA-CORE-WORK-BINDING-TARGET',
        severity: 'error',
        message: `${active.node.identity} must target an admitted @capability.`,
      });
    }
    if (active.profileRef !== null) {
      if (!active.profileNode) {
        findings.push({
          code: 'IA-CORE-WORK-BINDING-TARGET',
          severity: 'error',
          message: `${active.node.identity} names an unavailable or non-@agent-profile binding.profile.`,
        });
      } else if (
        active.targetNode &&
        !profileComposesCapability(handle, within, active.profileNode, active.targetNode.identity)
      ) {
        findings.push({
          code: 'IA-CORE-WORK-BINDING-TARGET',
          severity: 'error',
          message: `Profile ${active.profileNode.identity} does not compose target capability ${active.targetNode.identity}.`,
        });
      }
    }

    // Check blocking compliance errors on the bound capability (even in another folder) or its kit rules.
    if (active.targetNode) {
      findings.push(...capabilityAndKitFindingsFor(handle, within, active.targetNode));
    }

    if (findings.some((f) => f.severity === 'error') || !active.targetNode) {
      previews.push(
        Object.freeze({
          status: 'refused',
          activationAllowed: false,
          compatibility: 'not-applicable',
          workspaceIdentity: ownerWsNode.identity,
          workspaceName: ownerWsNode.name,
          localId,
          qualifiedId,
          workKindIdentity: wk.identity,
          workKindDigest: wk.digest ?? null,
          bindingIdentity: active.node.identity,
          bindingDigest: active.node.digest ?? null,
          capabilityIdentity: active.targetNode?.identity ?? null,
          capabilityName: active.targetNode?.name ?? null,
          capabilityDigest: active.targetNode?.digest ?? null,
          profileIdentity: active.profileNode?.identity ?? null,
          profileName: active.profileNode?.name ?? null,
          profileDigest: active.profileNode?.digest ?? null,
          implementation: active.implementation,
          serves: null,
          supersededBindings: Object.freeze(supersededIds),
          findings: Object.freeze(findings),
        }),
      );
      continue;
    }

    // In a narrowed scope, hidden superseding or colliding bindings cannot be ruled out; refuse rather than showing
    // an older or competing binding as live `bound` (without naming any hidden record).
    if (!completeScope) {
      previews.push(
        Object.freeze({
          status: 'refused',
          activationAllowed: false,
          compatibility: 'not-applicable',
          workspaceIdentity: ownerWsNode.identity,
          workspaceName: ownerWsNode.name,
          localId,
          qualifiedId,
          workKindIdentity: wk.identity,
          workKindDigest: wk.digest ?? null,
          bindingIdentity: active.node.identity,
          bindingDigest: active.node.digest ?? null,
          capabilityIdentity: active.targetNode.identity,
          capabilityName: active.targetNode.name,
          capabilityDigest: active.targetNode.digest ?? null,
          profileIdentity: active.profileNode?.identity ?? null,
          profileName: active.profileNode?.name ?? null,
          profileDigest: active.profileNode?.digest ?? null,
          implementation: active.implementation,
          serves: null,
          supersededBindings: Object.freeze(supersededIds),
          findings: Object.freeze<WorkKindBindingFinding[]>([
            {
              code: 'IA-CORE-WORK-BINDING-SCOPE',
              severity: 'error',
              message: `Live binding for ${qualifiedId} cannot be proven in a narrowed scope; query a complete scope to verify supersession and uniqueness.`,
            },
          ]),
        }),
      );
      continue;
    }

    const serves = readCapabilityServes(active.targetNode);
    const compat = evaluateRuntimeCompatibility(
      handle,
      within,
      ownerWsNode,
      wk,
      active.targetNode,
      workspaces,
      authoredRootsByWorkspace,
      snapshot.records,
      options.workspaceFacts,
    );
    findings.push(...compat.findings);

    const compatibleOrUnchecked = compat.compatibility === 'compatible' || compat.compatibility === 'unchecked';
    previews.push(
      Object.freeze({
        status: compatibleOrUnchecked ? 'bound' : 'refused',
        activationAllowed: compatibleOrUnchecked,
        compatibility: compat.compatibility,
        workspaceIdentity: ownerWsNode.identity,
        workspaceName: ownerWsNode.name,
        localId,
        qualifiedId,
        workKindIdentity: wk.identity,
        workKindDigest: wk.digest ?? null,
        bindingIdentity: active.node.identity,
        bindingDigest: active.node.digest ?? null,
        capabilityIdentity: active.targetNode.identity,
        capabilityName: active.targetNode.name,
        capabilityDigest: active.targetNode.digest ?? null,
        profileIdentity: active.profileNode?.identity ?? null,
        profileName: active.profileNode?.name ?? null,
        profileDigest: active.profileNode?.digest ?? null,
        implementation: active.implementation,
        serves,
        supersededBindings: Object.freeze(supersededIds),
        findings: Object.freeze(findings),
      }),
    );
  }

  return Object.freeze(
    previews.sort((a, b) => compare(a.qualifiedId, b.qualifiedId) || compare(a.workKindIdentity, b.workKindIdentity)),
  );
}

/**
 * Preview the work-kind binding state for one specific `@work-kind` (by canonical identity, record name, or
 * `<workspace>#<local-id>` shorthand). Returns `null` when no visible `@work-kind` matches uniquely within `within`.
 */
export function previewWorkKindBinding(
  handle: ReadHandle,
  request: PreviewWorkKindBindingRequest,
): WorkKindBindingPreview | null {
  const shorthand = parseWorkKindShorthand(request.workKind);
  const all = readWorkKindBindings(handle, {
    within: request.within,
    ...(shorthand ? { workspace: shorthand.workspace } : {}),
    ...(request.workspaceFacts ? { workspaceFacts: request.workspaceFacts } : {}),
  });
  const matches = all.filter((entry) =>
    shorthand
      ? entry.workspaceName === shorthand.workspace && entry.localId === shorthand.localId
      : entry.workKindIdentity === request.workKind ||
        entry.workKindIdentity.endsWith(`/${request.workKind}`) ||
        entry.qualifiedId === request.workKind,
  );
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Activate a live work-kind `@execution-binding` (runtime library API), strictly gated through:
 * 1. Fresh scope token check (`handle.snapshot({ within })` -> `IA-DB-STALE` / `IA-DB-SCOPE-UNAVAILABLE`),
 * 2. Checkout root verification (`request.pin.workspaceRoot` must match `handle.root` -> `IA-CORE-RUN-MISMATCH`) and
 *    existing pin cross-root ownership check (`readWorkKindPin` -> `IA-CORE-RUN-MISMATCH`),
 * 3. Complete-scope, Layer 3 admission, capability/kit compliance, and `#155` compatibility check
 *    (`assertWorkKindActivationAllowed`, refusing unevaluated `git-tree`/`no-git-tree`/host requirements),
 * 4. Derived kit provenance verification + optional sidecar parity check (`assertSidecarParity` ->
 *    `IA-CORE-BINDING-DIVERGENCE`), and
 * 5. Format-4 `work-binding.json` seven-tuple pin digest revalidation (`revalidateWorkKindPin` ->
 *    `IA-CORE-REBIND-REQUIRED` unless `rebind: true`).
 */
export function activateWorkKindBinding(
  handle: ReadHandle,
  request: ActivateWorkKindBindingRequest,
): ActivatedWorkKindBinding {
  const snapshot = handle.snapshot({ within: request.within });
  const handleRoot = canonicalWorkspaceRoot(handle.root);

  // 1. Verify caller workspaceRoot matches handle.root AND verify existing pin belongs to this checkout root first.
  let existingPin: WorkKindPin | null = null;
  if (request.pin) {
    if (!sameWorkspace(handleRoot, request.pin.workspaceRoot)) {
      throw new MethodError(
        `Requested workspaceRoot ${request.pin.workspaceRoot} does not match the opened handle root ${handleRoot}.`,
        'IA-CORE-RUN-MISMATCH',
        { pinnedRoot: handleRoot },
      );
    }
    existingPin = readWorkKindPin(request.pin.pinRoot, handleRoot);
  }

  // 2. Preview & gate on complete scope, admission, capability/kit errors, and compatibility BEFORE rebind checks so
  //    narrowed scopes, missing mandates, and hidden work kinds always surface their real refusal code.
  const preview = previewWorkKindBinding(handle, {
    within: request.within,
    workKind: request.workKind,
    ...(request.workspaceFacts ? { workspaceFacts: request.workspaceFacts } : {}),
  });
  assertWorkKindActivationAllowed(preview);

  const unevaluatedReq = preview.findings.find((f) => f.code === 'IA-CORE-NOT-EVALUATED');
  if (unevaluatedReq !== undefined) {
    throw new MethodError(
      `Cannot activate ${preview.qualifiedId} with unevaluated requirement: ${unevaluatedReq.message}`,
      'IA-CORE-WORK-COMPAT',
      { key: preview.qualifiedId },
    );
  }

  // 3. Derive authoritative kit provenance from the admitted capability + handleRoot (never trusting caller forgery).
  const capNode =
    preview.capabilityIdentity !== null
      ? (snapshot.records.find((r) => r.identity === preview.capabilityIdentity) ?? null)
      : null;
  const derivedKit = deriveCapabilityKitProvenance(capNode, handleRoot);

  if (request.pin) {
    if (request.pin.kitId !== undefined && request.pin.kitId !== derivedKit.kitId) {
      throw new MethodError(
        `Requested kitId '${request.pin.kitId ?? 'none'}' does not match admitted capability provenance '${derivedKit.kitId ?? 'workspace-local'}'.`,
        'IA-CORE-BINDING-DIVERGENCE',
        { key: preview.qualifiedId },
      );
    }
    if (request.pin.kitDigest !== undefined && request.pin.kitDigest !== derivedKit.kitDigest) {
      throw new MethodError(
        `Requested kitDigest '${request.pin.kitDigest ?? 'none'}' does not match admitted capability provenance '${derivedKit.kitDigest ?? 'workspace-local'}'.`,
        'IA-CORE-BINDING-DIVERGENCE',
        { key: preview.qualifiedId },
      );
    }
  }

  // 4. Optional sidecar parity check using authoritative derived kit provenance.
  if (request.sidecar) {
    if (request.sidecar.nativeKit !== undefined && request.sidecar.nativeKit !== derivedKit.kitId) {
      throw new MethodError(
        `Sidecar nativeKit '${request.sidecar.nativeKit ?? 'none'}' does not match admitted capability provenance '${derivedKit.kitId ?? 'workspace-local'}'.`,
        'IA-CORE-BINDING-DIVERGENCE',
        { key: `${request.sidecar.entry}.${request.sidecar.activity}` },
      );
    }
    const comparison = compareWorkKindWithSidecar(handle, {
      within: request.within,
      workKind: preview.qualifiedId,
      sidecar: request.sidecar.bindings,
      entry: request.sidecar.entry,
      activity: request.sidecar.activity,
      ...(request.workspaceFacts ? { workspaceFacts: request.workspaceFacts } : {}),
      workspaceRoot: handleRoot,
      nativeKit: derivedKit.kitId,
    });
    assertSidecarParity(comparison);
  }

  if (!request.pin) {
    return Object.freeze({ preview, pinnedWorkKind: null, pin: null, rebound: false });
  }

  // 5. Revalidate existing pin entry safely (`Object.hasOwn` guards prototype keys such as `constructor`).
  // Match by `workKindIdentity` first so two kinds that swapped `local-id`s each find and revalidate their own entry
  // rather than colliding on the other kind's old key; fall back to `preview.qualifiedId` only if no identity matches.
  let existingPinnedEntry: PinnedWorkKind | undefined;
  if (existingPin) {
    const direct = Object.hasOwn(existingPin.workKinds, preview.qualifiedId)
      ? existingPin.workKinds[preview.qualifiedId]
      : undefined;
    if (direct !== undefined && direct.workKindIdentity === preview.workKindIdentity) {
      existingPinnedEntry = direct;
    } else {
      const byIdentity = Object.entries(existingPin.workKinds).find(
        ([, entry]) => entry.workKindIdentity === preview.workKindIdentity,
      );
      if (byIdentity) {
        existingPinnedEntry = byIdentity[1];
      } else if (direct !== undefined) {
        existingPinnedEntry = direct;
      }
    }
  }

  if (existingPinnedEntry !== undefined && !request.pin.rebind) {
    revalidateWorkKindPin(existingPinnedEntry, {
      rootIdentity: handleRoot,
      workspaceIdentity: preview.workspaceIdentity,
      localId: preview.localId,
      workKindIdentity: preview.workKindIdentity,
      workKindDigest: preview.workKindDigest,
      bindingIdentity: preview.bindingIdentity,
      bindingDigest: preview.bindingDigest,
      capabilityIdentity: preview.capabilityIdentity,
      capabilityDigest: preview.capabilityDigest,
      authoredRevision: snapshot.authoredRevision,
      profileIdentity: preview.profileIdentity,
      profileDigest: preview.profileDigest,
      kitId: derivedKit.kitId,
      kitDigest: derivedKit.kitDigest,
      live: true,
    });
  }

  const needsWrite = existingPin === null || existingPinnedEntry === undefined || Boolean(request.pin.rebind);
  const rebound = existingPinnedEntry !== undefined && Boolean(request.pin.rebind);
  if (!needsWrite && existingPinnedEntry !== undefined) {
    return Object.freeze({
      preview,
      pinnedWorkKind: existingPinnedEntry,
      pin: existingPin,
      rebound: false,
    });
  }

  const nextEntry: PinnedWorkKind = Object.freeze({
    rootIdentity: handleRoot,
    workspaceIdentity: preview.workspaceIdentity,
    localId: preview.localId,
    workKindIdentity: preview.workKindIdentity,
    workKindDigest: preview.workKindDigest ?? '',
    bindingIdentity: preview.bindingIdentity ?? '',
    bindingDigest: preview.bindingDigest ?? '',
    capabilityIdentity: preview.capabilityIdentity ?? '',
    capabilityDigest: preview.capabilityDigest ?? '',
    authoredRevision: snapshot.authoredRevision,
    profileIdentity: preview.profileIdentity,
    profileDigest: preview.profileDigest,
    kitId: derivedKit.kitId,
    kitDigest: derivedKit.kitDigest,
  });

  const nextWorkKinds: Record<string, PinnedWorkKind> = { ...(existingPin?.workKinds ?? {}) };
  // Drop any prior key holding this same workKindIdentity (for example after a local-id rename or swap).
  for (const key of Object.keys(nextWorkKinds)) {
    if (key !== preview.qualifiedId && nextWorkKinds[key]?.workKindIdentity === preview.workKindIdentity) {
      delete nextWorkKinds[key];
    }
  }
  // If two work kinds swapped their `local-id`s, preserve any displaced entry belonging to a different workKindIdentity
  // under its unique `workKindIdentity` key rather than overwriting it, so both entries survive and revalidate cleanly.
  if (Object.hasOwn(nextWorkKinds, preview.qualifiedId)) {
    const displaced = nextWorkKinds[preview.qualifiedId]!;
    if (displaced.workKindIdentity !== preview.workKindIdentity) {
      nextWorkKinds[displaced.workKindIdentity] = displaced;
    }
  }
  nextWorkKinds[preview.qualifiedId] = nextEntry;
  const finalPin = writeWorkKindPin(
    request.pin.pinRoot,
    {
      workspace: { repositoryRoot: handleRoot, revision: snapshot.authoredRevision },
      task: request.pin.task ?? existingPin?.task ?? null,
      workKinds: nextWorkKinds,
    },
    existingPin ?? undefined,
  );

  return Object.freeze({
    preview,
    pinnedWorkKind: nextEntry,
    pin: finalPin,
    rebound,
  });
}

/**
 * Compare a native `@execution-binding` (`binding.kind work`) preview against a sidecar `.ia/bindings.json`
 * `<entry>.<activity>` plan (`planBinding`) with kit provenance verification. Surfaces capability/profile/kit
 * disagreement as `divergent`, unverified kit provenance as `name-only`, and unknown/invalid/narrowed/conflicted
 * states as `refused` rather than silently overriding either source.
 */
export function compareWorkKindWithSidecar(
  handle: ReadHandle,
  request: {
    readonly within: string;
    readonly workKind: string;
    readonly sidecar: Bindings | null;
    readonly entry: string;
    readonly activity: string;
    readonly workspaceFacts?: RuntimeWorkspaceFacts;
    readonly workspaceRoot?: string | null;
    readonly nativeKit?: string | null;
  },
): SidecarComparison {
  const nativePreview = previewWorkKindBinding(handle, {
    within: request.within,
    workKind: request.workKind,
    ...(request.workspaceFacts ? { workspaceFacts: request.workspaceFacts } : {}),
  });
  const planned = planBinding(request.sidecar, request.entry, request.activity);
  const activityKey = `${request.entry}.${request.activity}`;

  const capNode =
    nativePreview?.capabilityIdentity != null
      ? (handle
          .snapshot({ within: request.within })
          .records.find((r) => r.identity === nativePreview.capabilityIdentity) ?? null)
      : null;
  const nativeKit =
    request.nativeKit !== undefined
      ? request.nativeKit
      : deriveCapabilityKitProvenance(capNode, request.workspaceRoot).kitId;

  const nativeSummary = {
    status: nativePreview?.status ?? ('refused' as const),
    kit: nativeKit,
    capability: nativePreview?.capabilityName ?? null,
    profile: nativePreview?.profileName ?? null,
  };
  const sidecarSummary =
    planned.status === 'selected'
      ? {
          status: 'selected' as const,
          kit: planned.binding.kit,
          capability: planned.binding.capability,
          profile: planned.binding.profile ?? null,
          via: planned.binding.via,
        }
      : planned.status === 'conflict'
        ? { status: 'conflict' as const, kit: null, capability: null, profile: null, via: planned.via }
        : { status: 'none' as const, kit: null, capability: null, profile: null, via: null };

  if (nativePreview === null) {
    return Object.freeze({
      parity: 'refused',
      workKind: request.workKind,
      activityKey,
      native: nativeSummary,
      sidecar: sidecarSummary,
      refusal: {
        code: 'IA-CORE-BINDING-DIVERGENCE' as const,
        message: `Work-kind ${request.workKind} does not resolve to an admitted @work-kind; cannot verify parity against sidecar ${activityKey}.`,
      },
    });
  }

  if (
    nativeSummary.status === 'conflict' ||
    nativeSummary.status === 'refused' ||
    sidecarSummary.status === 'conflict'
  ) {
    const reason =
      sidecarSummary.status === 'conflict'
        ? `sidecar ${activityKey} has conflicting unranked kit candidates`
        : (nativePreview.findings.find((f) => f.severity === 'error')?.message ??
          `native work binding status is ${nativeSummary.status}`);
    return Object.freeze({
      parity: 'refused',
      workKind: request.workKind,
      activityKey,
      native: nativeSummary,
      sidecar: sidecarSummary,
      refusal: {
        code: 'IA-CORE-BINDING-DIVERGENCE' as const,
        message: `Cannot verify sidecar parity for ${request.workKind} vs ${activityKey}: ${reason}.`,
      },
    });
  }

  if (nativeSummary.status === 'unavailable') {
    const relevantOrphans = readOrphanWorkBindingsWithOwners(handle, { within: request.within }).filter(
      ({ band, pathOwners }) =>
        band === 100 &&
        (pathOwners.length === 0 || pathOwners.some((ws) => ws.identity === nativePreview.workspaceIdentity)),
    );
    if (relevantOrphans.length > 0) {
      const reason =
        relevantOrphans[0]!.orphan.findings[0]?.message ??
        `orphan work binding ${relevantOrphans[0]!.orphan.bindingIdentity} has missing or unresolved binding.work`;
      return Object.freeze({
        parity: 'refused',
        workKind: request.workKind,
        activityKey,
        native: nativeSummary,
        sidecar: sidecarSummary,
        refusal: {
          code: 'IA-CORE-BINDING-DIVERGENCE' as const,
          message: `Cannot verify sidecar parity for ${request.workKind} vs ${activityKey}: ${reason}`,
        },
      });
    }
  }

  if (nativeSummary.status === 'unavailable' && sidecarSummary.status === 'none') {
    return Object.freeze({
      parity: 'neither',
      workKind: request.workKind,
      activityKey,
      native: nativeSummary,
      sidecar: sidecarSummary,
    });
  }
  if (nativeSummary.status === 'bound' && sidecarSummary.status === 'none') {
    return Object.freeze({
      parity: 'native-only',
      workKind: request.workKind,
      activityKey,
      native: nativeSummary,
      sidecar: sidecarSummary,
    });
  }
  if (nativeSummary.status === 'unavailable' && sidecarSummary.status === 'selected') {
    return Object.freeze({
      parity: 'sidecar-only',
      workKind: request.workKind,
      activityKey,
      native: nativeSummary,
      sidecar: sidecarSummary,
    });
  }

  const sameCapability = nativeSummary.capability === sidecarSummary.capability;
  const sameProfile = nativeSummary.profile === sidecarSummary.profile;

  if (sameCapability && sameProfile) {
    if (nativeKit !== null && sidecarSummary.kit !== null) {
      if (nativeKit === sidecarSummary.kit) {
        return Object.freeze({
          parity: 'match',
          workKind: request.workKind,
          activityKey,
          native: nativeSummary,
          sidecar: sidecarSummary,
        });
      }
      const message = `Native work binding for ${request.workKind} resolves capability ${nativeSummary.capability ?? 'none'} from kit ${nativeKit}, which diverges from sidecar ${activityKey} kit ${sidecarSummary.kit}. Reconcile the binding explicitly before cutover.`;
      return Object.freeze({
        parity: 'divergent',
        workKind: request.workKind,
        activityKey,
        native: nativeSummary,
        sidecar: sidecarSummary,
        refusal: { code: 'IA-CORE-BINDING-DIVERGENCE' as const, message },
      });
    }
    const message = `Native work binding for ${request.workKind} (${nativeSummary.capability ?? 'none'}) matches sidecar ${activityKey} (${sidecarSummary.kit ?? 'none'}:${sidecarSummary.capability ?? 'none'}) by capability name only; native kit provenance is workspace-local or unverified.`;
    return Object.freeze({
      parity: 'name-only',
      workKind: request.workKind,
      activityKey,
      native: nativeSummary,
      sidecar: sidecarSummary,
      refusal: { code: 'IA-CORE-BINDING-DIVERGENCE' as const, message },
    });
  }

  const message = `Native work binding for ${request.workKind} (${nativeKit ? `${nativeKit}:` : ''}${nativeSummary.capability ?? 'none'}${nativeSummary.profile ? `#${nativeSummary.profile}` : ''}) diverges from sidecar ${activityKey} (${sidecarSummary.kit ?? 'none'}:${sidecarSummary.capability ?? 'none'}${sidecarSummary.profile ? `#${sidecarSummary.profile}` : ''}). Reconcile the binding explicitly before cutover.`;
  return Object.freeze({
    parity: 'divergent',
    workKind: request.workKind,
    activityKey,
    native: nativeSummary,
    sidecar: sidecarSummary,
    refusal: { code: 'IA-CORE-BINDING-DIVERGENCE' as const, message },
  });
}

/**
 * Fail closed when sidecar comparison finds divergence (`divergent`), unverified kit provenance (`name-only`),
 * or any native/sidecar/work-kind refusal (`refused`).
 */
export function assertSidecarParity(comparison: SidecarComparison): void {
  if (comparison.parity === 'divergent' || comparison.parity === 'refused' || comparison.parity === 'name-only') {
    throw new MethodError(
      comparison.refusal?.message ??
        `Sidecar parity failed for ${comparison.workKind} vs ${comparison.activityKey} (${comparison.parity}).`,
      'IA-CORE-BINDING-DIVERGENCE',
      { key: comparison.activityKey },
    );
  }
}
