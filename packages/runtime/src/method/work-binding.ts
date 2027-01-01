import type { CompiledField, CompiledRecord, CompiledValue, EdgeReference } from '@inventarch/language';
import { reaches } from '@inventarch/graph';
import type { Node } from '@inventarch/graph';
import { sourceTree } from '@inventarch/db';
import type { MembershipRow, ReadHandle } from '@inventarch/db';
import { planBinding } from './bindings.js';
import type { Bindings } from './bindings.js';
import { MethodError } from './errors.js';
import { readLock } from './kits.js';

/**
 * Draft read-only work-kind binding reader and sidecar comparison helper (WIR-7A: `#153` + `#154`).
 *
 * Live capability activation from `@execution-binding` (`binding.kind work`) stays strictly gated OFF in WIR-7A
 * (`WORK_KIND_BINDING_ACTIVATION_ENABLED === false`) until WIR-7B ships `#155` compatibility and 3-layer rule
 * precedence checks.
 */
export const WORK_KIND_BINDING_ACTIVATION_ENABLED = false as const;

/** Lowercase kebab-case slug rule for `@work-kind` `owner.local-id` (and `<workspace>#<local-id>` shorthands). */
export const WORK_KIND_LOCAL_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const WORKSPACE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;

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

export type WorkKindBindingStatus = 'bound-preview' | 'unavailable' | 'conflict' | 'refused';
export type WorkKindCompatibilityPreview = 'unchecked' | 'declared-pending-check' | 'not-applicable';

export interface WorkKindBindingFinding {
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

export interface WorkKindBindingPreview {
  readonly status: WorkKindBindingStatus;
  /** Live activation is gated off in WIR-7A until WIR-7B ships `#155` compatibility checks. */
  readonly activationAllowed: false;
  readonly compatibility: WorkKindCompatibilityPreview;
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
  readonly profileIdentity: string | null;
  readonly profileName: string | null;
  readonly implementation: string | null;
  readonly serves: CapabilityServesSummary | null;
  readonly supersededBindings: readonly string[];
  readonly findings: readonly WorkKindBindingFinding[];
}

export interface ReadWorkKindBindingsOptions {
  readonly within: string;
  /** Optional `@workspace` identity or name to narrow the preview. */
  readonly workspace?: string;
}

export interface PreviewWorkKindBindingRequest {
  readonly within: string;
  /** Canonical `@work-kind` identity, record name, or `<workspace>#<local-id>` shorthand. */
  readonly workKind: string;
}

export interface OrphanWorkBinding {
  readonly bindingIdentity: string;
  readonly workspaceIdentity: string | null;
  readonly workspaceName: string | null;
  readonly workReference: string | null;
  readonly findings: readonly WorkKindBindingFinding[];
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
const STORE_ARCHIVE_RE = /^\.ia\/distributions\/store\/([0-9a-f]{64})\/\.ia\/src\//;
const ADOPTED_KIT_RE = /^\.ia\/(?:adopted|open)\/([a-z][a-z0-9-]*)\/[0-9a-f]{64}\/\.ia\/src\//;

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
  expectedDiscriminator: string,
): Node | null {
  if (ref === null) return null;
  if (ref.kind === 'ref' && ref.discriminator !== expectedDiscriminator) return null;
  const resolution = handle.resolve(ref, { within });
  if (!resolution.ok) return null;
  const node = handle.get(resolution.identity, { within });
  if (!node || node.discriminator !== expectedDiscriminator) return null;
  return node;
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
  // Minimal workspaces without explicit `composition.sources`: share the exact same path-ownership rule used for
  // refused records, so another workspace's declared source folder never counts as this bare workspace's closure.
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

/**
 * Per-workspace fail-closed admission check: isolates bad records to the workspace whose most specific authored root
 * owns them (never letting a broken record in a nested child or sibling workspace refuse an unrelated workspace). On
 * complete scopes, names the bad record's path and line; on narrowed scopes, fails closed without disclosing hidden
 * paths or identities (PT5).
 */
function workspaceAdmissionFindingsFor(
  handle: ReadHandle,
  within: string,
  ownerWsNode: Node,
  workspaces: readonly Node[],
  authoredRootsByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
): readonly WorkKindBindingFinding[] {
  const isSystemOrFloor = (rawPath: string): boolean => {
    const norm = posix(rawPath);
    return norm.startsWith('.ia/src/systems/') || norm.startsWith('.ia/src/floor/');
  };
  const ownsOrUnclaimed = (rawPath: string): boolean => {
    const owners = owningWorkspacesOfPath(rawPath, workspaces, authoredRootsByWorkspace);
    if (owners.length > 0) return owners.some((ws) => ws.identity === ownerWsNode.identity);
    return !isSystemOrFloor(rawPath);
  };
  const relevantUnadmitted = handle.unadmitted.filter(
    (u) =>
      u.band === 100 &&
      (u.word === undefined ||
        u.word === 'workspace' ||
        u.word === 'work-kind' ||
        u.word === 'execution-binding' ||
        u.word === 'mandate') &&
      (u.identity === ownerWsNode.identity || ownsOrUnclaimed(u.path)),
  );
  const relevantReportErrors = handle.report.findings.filter(
    (f) =>
      f.severity === 'error' &&
      (f.code.startsWith('IA-COMP-WORK-KIND') ||
        f.code.startsWith('IA-COMP-WORK-BINDING') ||
        f.code.startsWith('IA-COMP-WORK-COMPAT')) &&
      (f.identity === ownerWsNode.identity || ownsOrUnclaimed(f.path)),
  );
  if (relevantUnadmitted.length === 0 && relevantReportErrors.length === 0) return [];
  if (!handle.isCompleteScope(within)) {
    return [
      {
        code: 'IA-CORE-WORK-BINDING-ADMISSION',
        severity: 'error',
        message: `Workspace ${ownerWsNode.name} has unadmitted or invalid workspace, work-kind, execution-binding, or mandate records.`,
      },
    ];
  }
  const findings: WorkKindBindingFinding[] = [];
  const seen = new Set<string>();
  for (const f of relevantReportErrors) {
    const msg = `${posix(f.path)}:${f.line}: ${f.message}`;
    const key = `${f.code}\0${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ code: f.code, severity: 'error', message: msg });
  }
  for (const u of relevantUnadmitted) {
    const code = u.finding.code || 'IA-CORE-WORK-BINDING-ADMISSION';
    const msg = `${posix(u.path)}:${u.line}: ${u.finding.message}`;
    const key = `${code}\0${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ code, severity: 'error', message: msg });
  }
  return findings;
}

function nativeCapabilityKitOf(capNode: Node | null, workspaceRoot?: string | null): string | null {
  if (!capNode || capNode.band === 100) return null;
  const path = posix(capNode.source.path);
  const storeMatch = STORE_ARCHIVE_RE.exec(path);
  if (storeMatch !== null && workspaceRoot) {
    try {
      const lock = readLock(workspaceRoot);
      const archive = storeMatch[1]!;
      for (const pkg of lock?.packages ?? []) {
        if (pkg.archive === archive) return pkg.id;
      }
      for (const entry of lock?.entries ?? []) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as {
          readonly kind?: unknown;
          readonly archive?: unknown;
          readonly id?: unknown;
          readonly kits?: unknown;
        };
        if (rec.archive === archive && typeof rec.id === 'string') return rec.id;
        if (rec.kind === 'package' && Array.isArray(rec.kits)) {
          for (const kit of rec.kits) {
            if (!kit || typeof kit !== 'object') continue;
            const nested = kit as { readonly archive?: unknown; readonly id?: unknown };
            if (nested.archive === archive && typeof nested.id === 'string') return nested.id;
          }
        }
      }
    } catch {
      return null;
    }
  }
  const adoptedMatch = ADOPTED_KIT_RE.exec(path);
  if (adoptedMatch !== null) return adoptedMatch[1]!;
  return null;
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

/**
 * Guard that enforces WIR-7A's activation boundary: live capability activation from work-kind `@execution-binding`
 * records stays gated off while `WORK_KIND_BINDING_ACTIVATION_ENABLED` is `false` until WIR-7B ships `#155`
 * compatibility and 3-layer precedence checks.
 */
export function assertWorkKindActivationAllowed(): never {
  if (!WORK_KIND_BINDING_ACTIVATION_ENABLED) {
    throw new MethodError(
      'Live capability activation from @execution-binding (binding.kind work) is gated off until #155 compatibility checks are active; use previewWorkKindBinding for read-only inspection.',
      'IA-CORE-WORK-BINDING-GATED',
    );
  }
  throw new MethodError('Unreachable in WIR-7A.', 'IA-CORE-WORK-BINDING-GATED');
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

function formatRefLabel(ref: EdgeReference | null): string | null {
  if (ref === null) return null;
  return ref.kind === 'ref' ? `@${ref.discriminator} ${ref.name}` : ref.identity;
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
    .filter((node) => node.discriminator === 'execution-binding' && scalarText(node, 'binding', 'kind') === 'work')
    .sort((a, b) => compare(a.identity, b.identity));

  const results: { readonly orphan: OrphanWorkBinding; readonly pathOwners: readonly Node[]; readonly band: number }[] =
    [];
  for (const node of rawWorkBindings) {
    const workRef = singleRef(node, 'binding', 'work');
    const workNode = resolveRefNode(handle, within, workRef, 'work-kind');
    if (workNode && workNode.system === 'workspace-system') continue;
    // In a narrowed scope, a declared binding.work may point to a valid @work-kind outside `within`; only flag a
    // literally absent binding.work field rather than misreporting hidden targets as broken.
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
  return results;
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
 * Read-only preview of `@execution-binding` (`binding.kind work`) bindings for all live admitted `@work-kind` records
 * visible within `options.within`. Never activates a capability, never writes a pin, and respects explicit supersession,
 * owner parity, band-100 closure, and `unchecked` status when `@capability` omits `serves`.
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

  const allWorkKinds = snapshot.records
    .filter((node) => node.discriminator === 'work-kind' && node.system === 'workspace-system')
    .sort((a, b) => compare(a.identity, b.identity));
  const workKindById = new Map<string, Node>(allWorkKinds.map((node) => [node.identity, node]));

  // Identify superseded (retired) @work-kind records with defensive same-owner parity.
  const retiredWorkKinds = new Set<string>();
  for (const wk of allWorkKinds) {
    const wkOwner = resolveRefNode(handle, within, singleRef(wk, 'owner', 'workspace'), 'workspace');
    if (!wkOwner) continue;
    for (const edge of wk.edges) {
      if (edge.predicate !== 'supersede') continue;
      const target = resolveRefNode(handle, within, edge.reference, 'work-kind');
      if (!target || target.system !== 'workspace-system' || target.identity === wk.identity) continue;
      const targetOwner = resolveRefNode(handle, within, singleRef(target, 'owner', 'workspace'), 'workspace');
      if (targetOwner && targetOwner.identity === wkOwner.identity) retiredWorkKinds.add(target.identity);
    }
  }

  const rawWorkBindings = snapshot.records
    .filter((node) => node.discriminator === 'execution-binding' && scalarText(node, 'binding', 'kind') === 'work')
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

  // Build and validate supersession edges among work bindings.
  const supersedesEdge = new Map<string, string>(); // newer -> older
  const supersededBy = new Map<string, string[]>(); // older -> [newer...]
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
    if (
      !b.workspaceNode ||
      !older.workspaceNode ||
      b.workspaceNode.identity !== older.workspaceNode.identity ||
      !b.workNode ||
      !older.workNode ||
      b.workNode.identity !== older.workNode.identity
    ) {
      const err: WorkKindBindingFinding = {
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        severity: 'error',
        message: `${b.node.identity} can only supersede an execution-binding with the same workspace and work-kind.`,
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

  // Flag branching supersession (two bindings superseding the same target) and cycles.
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

  const workspaces = snapshot.records.filter((n) => n.discriminator === 'workspace' && n.system === 'workspace-system');

  // Group all work bindings by target work-kind identity. Orphan work bindings (missing or unresolved binding.work)
  // are surfaced directly by `readOrphanWorkBindings` without refusing unrelated healthy work kinds.
  const bindingsByWorkKind = new Map<string, ParsedWorkBinding[]>();
  for (const b of parsedBindings) {
    if (!b.workNode || b.workNode.system !== 'workspace-system') continue;
    const list = bindingsByWorkKind.get(b.workNode.identity) ?? [];
    list.push(b);
    bindingsByWorkKind.set(b.workNode.identity, list);
  }

  const admissionCache = new Map<string, readonly WorkKindBindingFinding[]>();
  const admissionFindingsFor = (wsNode: Node): readonly WorkKindBindingFinding[] => {
    let cached = admissionCache.get(wsNode.identity);
    if (!cached) {
      cached = workspaceAdmissionFindingsFor(handle, within, wsNode, workspaces, authoredRootsByWorkspace);
      admissionCache.set(wsNode.identity, cached);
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

    // If this @work-kind is retired (superseded), skip it unless a live binding still points to it (which must refuse!).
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
          profileIdentity: liveAttached[0]!.profileNode?.identity ?? null,
          profileName: liveAttached[0]!.profileNode?.name ?? null,
          implementation: liveAttached[0]!.implementation,
          serves: null,
          supersededBindings: Object.freeze(
            attached.filter((b) => cleanlySuperseded.has(b.node.identity)).map((b) => b.node.identity),
          ),
          findings: Object.freeze<WorkKindBindingFinding[]>([
            {
              code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
              severity: 'error',
              message: `Live execution-binding ${liveAttached[0]!.node.identity} targets retired @work-kind ${wk.identity}; rebind explicitly to the replacement @work-kind.`,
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

    const admissionErrors = admissionFindingsFor(ownerWsNode);
    if (admissionErrors.length > 0) {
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
          profileIdentity: null,
          profileName: null,
          implementation: null,
          serves: null,
          supersededBindings: Object.freeze(supersededIds),
          findings: Object.freeze<WorkKindBindingFinding[]>([...admissionErrors]),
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
            profileIdentity: null,
            profileName: null,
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
          profileIdentity: null,
          profileName: null,
          implementation: null,
          serves: null,
          supersededBindings: Object.freeze(supersededIds),
          findings: Object.freeze([]),
        }),
      );
      continue;
    }

    const findings: WorkKindBindingFinding[] = [];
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
          profileIdentity: null,
          profileName: null,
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

    const hasError = findings.some((f) => f.severity === 'error');
    if (hasError || !active.targetNode) {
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
          profileIdentity: active.profileNode?.identity ?? null,
          profileName: active.profileNode?.name ?? null,
          implementation: active.implementation,
          serves: null,
          supersededBindings: Object.freeze(supersededIds),
          findings: Object.freeze(findings),
        }),
      );
      continue;
    }

    // In a narrowed scope, hidden superseding or colliding bindings cannot be ruled out; refuse rather than showing
    // an older or competing binding as live `bound-preview` (without naming any hidden record).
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
          profileIdentity: active.profileNode?.identity ?? null,
          profileName: active.profileNode?.name ?? null,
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
    let compatibility: WorkKindCompatibilityPreview;
    if (serves === null) {
      compatibility = 'unchecked';
      findings.push({
        code: 'IA-CORE-WORK-COMPAT-UNCHECKED',
        severity: 'warning',
        message: `Target capability ${active.targetNode.identity} declares no serves section; compatibility is unchecked.`,
      });
    } else {
      compatibility = 'declared-pending-check';
    }

    previews.push(
      Object.freeze({
        status: 'bound-preview',
        activationAllowed: false,
        compatibility,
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
        profileIdentity: active.profileNode?.identity ?? null,
        profileName: active.profileNode?.name ?? null,
        implementation: active.implementation,
        serves,
        supersededBindings: Object.freeze(supersededIds),
        findings: Object.freeze(findings),
      }),
    );
  }

  // Ensure referenced work kinds map cleanly without leaking hidden records outside `within`.
  void workKindById;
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
 * Compare a native `@execution-binding` (`binding.kind work`) preview against a sidecar `.ia/bindings.json`
 * `<entry>.<activity>` plan (`planBinding`). Surfaces unexplained disagreement as `parity: 'divergent'` with
 * `IA-CORE-BINDING-DIVERGENCE` rather than silently overriding either source.
 */
export function compareWorkKindWithSidecar(
  handle: ReadHandle,
  request: {
    readonly within: string;
    readonly workKind: string;
    readonly sidecar: Bindings | null;
    readonly entry: string;
    readonly activity: string;
    /** Optional workspace root used to resolve installed kit provenance from `.ia/distributions.lock.json`. */
    readonly workspaceRoot?: string | null;
    /** Optional explicit native kit id when known by caller (overrides path/lock provenance inference). */
    readonly nativeKit?: string | null;
  },
): SidecarComparison {
  const nativePreview = previewWorkKindBinding(handle, { within: request.within, workKind: request.workKind });
  const planned = planBinding(request.sidecar, request.entry, request.activity);
  const activityKey = `${request.entry}.${request.activity}`;

  const capNode =
    nativePreview?.capabilityIdentity != null
      ? (handle
          .snapshot({ within: request.within })
          .records.find((r) => r.identity === nativePreview.capabilityIdentity) ?? null)
      : null;
  const nativeKit =
    request.nativeKit !== undefined ? request.nativeKit : nativeCapabilityKitOf(capNode, request.workspaceRoot);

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
  if (nativeSummary.status === 'bound-preview' && sidecarSummary.status === 'none') {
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
