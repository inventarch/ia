/**
 * Card compilation and direct on-disk workspace card loading for the shared intent resolver.
 *
 * - `compileCards()` is a pure function over raw workspace card inputs with strict per-principal pre-filtering
 *   BEFORE indexing, DF/IDF, counts, or revision computation (zero existence oracle).
 * - `loadWorkspaceCards()` and `loadRegisteredCards()` read registered and launch workspaces directly through
 *   `@inventarch/db` (`open`) and `checkRoot(root, 'read', { limits })`, dropping mandate-denied roots silently
 *   and failing closed (`scopeComplete: false`, zero stale prose) on refresh or admission errors.
 */
import { existsSync, lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { CompiledField, CompiledRecord, CompiledValue } from '@inventarch/language';
import { open, unaliased } from '@inventarch/db';
import type { InputLimits } from '@inventarch/db';
import { MethodError } from '../method/errors.js';
import { REGISTRY_FORMAT, readRegistry } from '../method/registry.js';
import type { RegisteredWorkspace } from '../method/registry.js';
import { checkRoot } from '../method/root.js';
import { identical, workspaceIdentity, workspaceKey } from '../method/workspace-identity.js';
import type { IdentityProbe, WorkspaceIdentity } from '../method/workspace-identity.js';
import { isPathWithin, normalizePosixPath, sanitizeDisplayText, sha256Digest } from './score.js';
import { MAX_IDENTIFIER_LENGTH, PURPOSE_UNSET_PLACEHOLDER, RESOLVER_INDEX_FORMAT } from './types.js';
import type {
  CanonicalTargetKey,
  ExecutionAvailability,
  IncompleteReason,
  RawWorkKindInput,
  RawWorkspaceCardInput,
  ScopedCardSet,
  SharedPathGroup,
  UnreadableWorkspaceRef,
  WorkKindCard,
  WorkspacePurposeCard,
} from './types.js';

export function isPurposePlaceholder(purposeSays: string | null | undefined): boolean {
  if (purposeSays == null) return true;
  const trimmed = purposeSays.trim();
  if (trimmed.length === 0) return true;
  return trimmed === PURPOSE_UNSET_PLACEHOLDER;
}

export function formatDisplayTarget(
  key: Pick<CanonicalTargetKey, 'canonicalRoot' | 'locationId' | 'workspaceId' | 'localId'>,
  duplicateWorkspaceIds: ReadonlySet<string>,
  _locationLabel: string | null = null,
): string {
  const ws = sanitizeDisplayText(key.workspaceId, MAX_IDENTIFIER_LENGTH) ?? key.workspaceId;
  const local =
    key.localId !== null && key.localId.length > 0
      ? `#${sanitizeDisplayText(key.localId, MAX_IDENTIFIER_LENGTH) ?? key.localId}`
      : '';
  if (duplicateWorkspaceIds.has(key.workspaceId)) {
    // Always qualify duplicate checkouts using the unique, space-free `locationId` (preserving full accepted ids up
    // to MAX_IDENTIFIER_LENGTH) so the displayed token can always be typed straight back into `ia_resolve_intent`;
    // human labels stay on `candidate.locationLabel`.
    const rawQualifier = key.locationId || key.canonicalRoot;
    const qualifier = sanitizeDisplayText(rawQualifier, MAX_IDENTIFIER_LENGTH) ?? rawQualifier;
    return `${ws}@${qualifier}${local}`;
  }
  return `${ws}${local}`;
}

function normalizeWorkKind(
  ws: {
    readonly canonicalRoot: string;
    readonly rootKey: string;
    readonly locationId: string;
    readonly workspaceId: string;
  },
  rawKind: RawWorkKindInput,
): WorkKindCard {
  const localId = rawKind.localId ?? rawKind.local_id ?? rawKind['local-id'] ?? '';
  const deliveryRaw = rawKind.delivery ?? {};
  const words = deliveryRaw.words ?? [];
  const artifactType = deliveryRaw.artifactType ?? deliveryRaw.artifact_type ?? deliveryRaw['artifact-type'] ?? null;
  const artifactSet = deliveryRaw.artifactSet ?? deliveryRaw.artifact_set ?? deliveryRaw['artifact-set'] ?? null;
  const form: 'words' | 'artifact' = artifactType !== null && artifactType.length > 0 ? 'artifact' : 'words';
  const avail = rawKind.executionAvailability ?? rawKind.execution_availability ?? {};
  const available = avail.available ?? false;
  const executionAvailability: ExecutionAvailability = Object.freeze({
    available,
    bindingState: avail.bindingState ?? (avail.available === undefined ? 'unchecked' : available ? 'bound' : 'unbound'),
    mandateState:
      avail.mandateState ?? (avail.available === undefined ? 'unchecked' : available ? 'covered' : 'insufficient'),
    reason:
      avail.reason ??
      (available
        ? 'Binding and mandate checks must still be revalidated at destination.'
        : `No verified live binding or execution mandate covers ${ws.workspaceId}#${localId}.`),
  });

  return Object.freeze({
    key: Object.freeze({
      canonicalRoot: ws.canonicalRoot,
      rootKey: ws.rootKey,
      locationId: ws.locationId,
      workspaceId: ws.workspaceId,
      localId,
    }),
    recordId: rawKind.recordId ?? rawKind.id ?? `${ws.workspaceId}-${localId}`,
    transforms: String(rawKind.transforms ?? rawKind.meaning?.says ?? rawKind.says ?? ''),
    answers: String(rawKind.answers ?? rawKind.meaning?.answers ?? ''),
    reads: Object.freeze([...(rawKind.reads ?? rawKind.knowledge?.reads ?? [])]),
    readRefs: Object.freeze([
      ...(rawKind.readRefs ?? rawKind.knowledge?.readRefs ?? rawKind.knowledge?.['read-refs'] ?? []),
    ]),
    readSources: Object.freeze([
      ...(rawKind.readSources ?? rawKind.knowledge?.readSources ?? rawKind.knowledge?.['read-sources'] ?? []),
    ]),
    keeps: Object.freeze([...(rawKind.keeps ?? rawKind.knowledge?.keeps ?? [])]),
    keepRefs: Object.freeze([
      ...(rawKind.keepRefs ?? rawKind.knowledge?.keepRefs ?? rawKind.knowledge?.['keep-refs'] ?? []),
    ]),
    keepSources: Object.freeze([
      ...(rawKind.keepSources ?? rawKind.knowledge?.keepSources ?? rawKind.knowledge?.['keep-sources'] ?? []),
    ]),
    delivery: Object.freeze({
      form,
      ...(words.length > 0 ? { words: Object.freeze([...words]) } : {}),
      ...(artifactType !== null && artifactType.length > 0 ? { artifactType } : {}),
      ...(artifactSet !== null && artifactSet.length > 0 ? { artifactSet } : {}),
      destination: String(deliveryRaw.destination ?? ''),
      acceptance: String(deliveryRaw.acceptance ?? ''),
    }),
    supersedes: rawKind.supersedes ?? null,
    retired: Boolean(rawKind.retired),
    supersededBy: rawKind.supersededBy ?? rawKind.superseded_by ?? null,
    executionAvailability,
  });
}

export interface CompileCardsOptions {
  readonly principal?: string | undefined;
  readonly authorize?: ((raw: RawWorkspaceCardInput, principal: string) => boolean) | null | undefined;
  readonly aliasRevision?: string | undefined;
  readonly scopeComplete?: boolean | undefined;
  readonly incompleteReason?: IncompleteReason | undefined;
  readonly unreadableWorkspaces?: readonly UnreadableWorkspaceRef[] | undefined;
}

// A caller can supply a precompiled snapshot. A success flag cannot override evidence of a failed refresh.
export function hasCompleteScope(
  scope: Pick<ScopedCardSet, 'scopeComplete' | 'incompleteReason' | 'unreadableWorkspaces'>,
): boolean {
  return scope.scopeComplete === true && scope.incompleteReason === null && scope.unreadableWorkspaces.length === 0;
}

function makeUnreadableRef(locationId: string, label: string | null | undefined): UnreadableWorkspaceRef {
  return Object.freeze({
    locationId: sanitizeDisplayText(locationId, MAX_IDENTIFIER_LENGTH) ?? locationId.slice(0, MAX_IDENTIFIER_LENGTH),
    label: sanitizeDisplayText(label, MAX_IDENTIFIER_LENGTH),
  });
}

function slugifyLaunchLocationId(folderName: string, usedIds: ReadonlySet<string>, canonicalRoot: string): string {
  const raw = folderName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
  const base = (raw.length > 0 ? raw : 'workspace').slice(0, MAX_IDENTIFIER_LENGTH);
  if (!usedIds.has(base)) return base;
  const suffix = `-${workspaceKey(canonicalRoot).slice(0, 8)}`;
  return `${base.slice(0, MAX_IDENTIFIER_LENGTH - suffix.length)}${suffix}`;
}

/**
 * Compile cards from workspace projections with strict per-principal pre-filtering.
 *
 * Unauthorized/hidden workspaces are excluded BEFORE indexing, DF/IDF, counts, or revision computation.
 * Eligible workspaces whose refresh/identity verification failed are withheld completely (zero stale prose)
 * and mark `scopeComplete = false, incompleteReason = 'scope-incomplete'`.
 */
export function compileCards(
  rawWorkspaces: readonly RawWorkspaceCardInput[],
  options: CompileCardsOptions = {},
): ScopedCardSet {
  const principal = options.principal ?? 'default';
  const authorize = options.authorize ?? null;
  const aliasRevision = options.aliasRevision ?? 'aliases:none';

  const visibleCards: WorkspacePurposeCard[] = [];
  let excludedPlaceholderCount = 0;
  const unreadableList: UnreadableWorkspaceRef[] = (options.unreadableWorkspaces ?? []).map((ref) =>
    makeUnreadableRef(ref.locationId, ref.label),
  );
  const seenUnreadableIds = new Set(unreadableList.map((ref) => ref.locationId));
  const recordUnreadable = (locationId: string, label: string | null | undefined): void => {
    const ref = makeUnreadableRef(locationId, label);
    if (!seenUnreadableIds.has(ref.locationId)) {
      seenUnreadableIds.add(ref.locationId);
      unreadableList.push(ref);
    }
  };

  for (const raw of rawWorkspaces) {
    // 1. Per-principal read authorization pre-filter BEFORE everything else.
    const readableByFlag = raw.authorized !== false && raw.hidden !== true;
    const readableByAccessList = Array.isArray(raw.readableBy) ? raw.readableBy.includes(principal) : true;
    const readableByFn = typeof authorize === 'function' ? Boolean(authorize(raw, principal)) : true;
    if (!readableByFlag || !readableByAccessList || !readableByFn) {
      continue;
    }

    const rawWsId = String(raw.workspaceId ?? raw.id ?? '');
    const rawLocId = String(raw.locationId ?? rawWsId);
    const rawKinds = raw.workKinds ?? raw.work_kinds ?? raw.kinds ?? [];
    const hasOverlongId =
      rawWsId.length > MAX_IDENTIFIER_LENGTH ||
      rawLocId.length > MAX_IDENTIFIER_LENGTH ||
      rawKinds.some((kind) => {
        const lid = kind.localId ?? kind.local_id ?? kind['local-id'] ?? '';
        return lid.length > MAX_IDENTIFIER_LENGTH;
      });

    // 2. Refresh / physical-root identity / identifier-length check on an eligible readable workspace.
    if (
      raw.refreshFailed === true ||
      raw.junctionMoved === true ||
      raw.retargeted === true ||
      raw.invalidRevision === true ||
      hasOverlongId
    ) {
      recordUnreadable(rawLocId || rawWsId || 'workspace', raw.label);
      continue;
    }

    const workspaceId = rawWsId;
    const canonicalRoot = normalizePosixPath(raw.canonicalRoot ?? raw.root ?? `/workspaces/${workspaceId}`);
    const rootKey = raw.rootKey ?? sha256Digest(canonicalRoot).slice(0, 24);
    const locationId = rawLocId;

    const purposeObj = typeof raw.purpose === 'object' && raw.purpose !== null ? raw.purpose : null;
    const purposeSays =
      purposeObj !== null
        ? (purposeObj.says ?? null)
        : typeof raw.purpose === 'string'
          ? raw.purpose
          : (raw.purposeSays ?? null);
    const selectWhen =
      purposeObj?.selectWhen ??
      purposeObj?.select_when ??
      purposeObj?.['select-when'] ??
      raw.selectWhen ??
      raw.select_when ??
      raw['select-when'] ??
      null;
    const avoidWhen =
      purposeObj?.avoidWhen ??
      purposeObj?.avoid_when ??
      purposeObj?.['avoid-when'] ??
      raw.avoidWhen ??
      raw.avoid_when ??
      raw['avoid-when'] ??
      null;

    const placeholder = isPurposePlaceholder(purposeSays);
    if (placeholder) excludedPlaceholderCount += 1;

    const baseWs = {
      canonicalRoot,
      rootKey,
      locationId,
      label: raw.label ?? null,
      workspaceId,
      authoredRevision: String(raw.authoredRevision ?? raw.revision ?? 'rev-1'),
      captureRevision: raw.captureRevision ?? null,
      purposeSays: purposeSays == null ? null : String(purposeSays),
      selectWhen: selectWhen == null ? null : String(selectWhen),
      avoidWhen: avoidWhen == null ? null : String(avoidWhen),
      isPlaceholder: placeholder,
      decides: Object.freeze([...(raw.decides ?? raw.composition?.decides ?? [])]),
      covers: Object.freeze(
        (raw.covers ?? raw.authority?.covers ?? []).map((cover) =>
          cover.startsWith('/') || /^[A-Za-z]:/.test(cover)
            ? normalizePosixPath(cover)
            : normalizePosixPath(`${canonicalRoot}/${cover}`),
        ),
      ),
      lobbyTerms: Object.freeze([...(raw.lobbyTerms ?? raw.lobby_terms ?? [])]),
      untrustedData: true as const,
    };

    const workKinds = Object.freeze(rawKinds.map((kind) => normalizeWorkKind(baseWs, kind)));

    visibleCards.push(Object.freeze({ ...baseWs, workKinds }));
  }

  // Detect duplicate workspaceIds across distinct visible canonical roots.
  const rootsByWorkspaceId = new Map<string, Set<string>>();
  for (const card of visibleCards) {
    let set = rootsByWorkspaceId.get(card.workspaceId);
    if (set === undefined) {
      set = new Set();
      rootsByWorkspaceId.set(card.workspaceId, set);
    }
    set.add(card.canonicalRoot);
  }
  const duplicateWorkspaceIds = new Set(
    [...rootsByWorkspaceId.entries()].filter(([, roots]) => roots.size > 1).map(([id]) => id),
  );

  // Detect parent/child shared path overlap among visible workspaces.
  const sharedPathGroups: SharedPathGroup[] = [];
  for (let i = 0; i < visibleCards.length; i += 1) {
    for (let j = i + 1; j < visibleCards.length; j += 1) {
      const a = visibleCards[i]!;
      const b = visibleCards[j]!;
      const aPaths = [a.canonicalRoot, ...a.covers];
      const bPaths = [b.canonicalRoot, ...b.covers];
      for (const ap of aPaths) {
        for (const bp of bPaths) {
          if (isPathWithin(ap, bp) || isPathWithin(bp, ap)) {
            const overlapPath = ap.length >= bp.length ? ap : bp;
            sharedPathGroups.push(
              Object.freeze({
                path: overlapPath,
                workspaceKeys: Object.freeze([a.rootKey, b.rootKey] as const),
                workspaceIds: Object.freeze([a.workspaceId, b.workspaceId] as const),
              }),
            );
          }
        }
      }
    }
  }

  // Known refresh failures take precedence over an absent or contradictory flag.
  const scopeComplete = hasCompleteScope({
    scopeComplete: options.scopeComplete ?? true,
    incompleteReason: options.incompleteReason ?? null,
    unreadableWorkspaces: unreadableList,
  });
  const revMaterial = visibleCards
    .map((card) => `${card.rootKey}:${card.workspaceId}:${card.authoredRevision}:${card.isPlaceholder}`)
    .sort()
    .join('|');
  const indexRevision = sha256Digest(`${RESOLVER_INDEX_FORMAT}|${revMaterial}|${aliasRevision}`);

  return Object.freeze({
    format: RESOLVER_INDEX_FORMAT,
    principalKey: sha256Digest(`principal:${principal}`),
    indexRevision,
    cards: Object.freeze(visibleCards),
    excludedPlaceholderCount,
    scopeComplete,
    incompleteReason: scopeComplete ? null : 'scope-incomplete',
    unreadableWorkspaces: Object.freeze(unreadableList),
    duplicateWorkspaceIds,
    sharedPathGroups: Object.freeze(sharedPathGroups),
  });
}

// ---------------------------------------------------------------------------
// Direct on-disk workspace loader (reads admitted @workspace & @work-kind via @inventarch/db)
// ---------------------------------------------------------------------------

function sectionFields(record: CompiledRecord, sectionName: string, key: string): readonly CompiledValue[] {
  const fields = record.sections
    .filter((section) => section.name === sectionName)
    .flatMap((section) => section.fields)
    .filter((child): child is CompiledField => 'key' in child && child.key === key);
  return fields.flatMap((field) => (field.value.kind === 'list' ? field.value.items : [field.value]));
}

function scalarText(record: CompiledRecord, sectionName: string, key: string): string | null {
  for (const value of sectionFields(record, sectionName, key)) {
    if (value.kind === 'scalar' || value.kind === 'string' || value.kind === 'prose') return value.text;
  }
  return null;
}

function textList(record: CompiledRecord, sectionName: string, key: string): readonly string[] {
  const out: string[] = [];
  for (const value of sectionFields(record, sectionName, key)) {
    if (value.kind === 'scalar' || value.kind === 'string' || value.kind === 'prose') out.push(value.text);
  }
  return out;
}

function refList(record: CompiledRecord, sectionName: string, key: string): readonly string[] {
  const out: string[] = [];
  for (const value of sectionFields(record, sectionName, key)) {
    if (value.kind === 'ref') {
      out.push(`@${value.discriminator} ${value.name}${value.fragment ? `#${value.fragment}` : ''}`);
    }
  }
  return out;
}

function singleRefName(record: CompiledRecord, sectionName: string, key: string): string | null {
  for (const value of sectionFields(record, sectionName, key)) {
    if (value.kind === 'ref') return value.name;
  }
  return null;
}

export interface WorkspaceLoadLocation {
  readonly id: string;
  readonly root: string;
  readonly label?: string | undefined;
  /**
   * When true (format-2 registry rows, which store real paths at registration time), fail closed (`incomplete`) if
   * the stored path was replaced by a symlink or now resolves to a different real path.
   */
  readonly requireRealRoot?: boolean | undefined;
}

export type WorkspaceLoadResult =
  | { readonly status: 'ok'; readonly cards: readonly RawWorkspaceCardInput[] }
  | { readonly status: 'unauthorized' }
  | { readonly status: 'incomplete' };

const MANDATE_DENY_CODES: ReadonlySet<string> = new Set([
  'IA-RUNTIME-MANDATE-MOVE',
  'IA-RUNTIME-MANDATE-WORD',
  'IA-RUNTIME-MANDATE-ACTOR',
]);

// A registration may disappear or lose access between identity probing and inspection.
function verifiedRoot(path: string, real: string): boolean {
  try {
    return lstatSync(path).isDirectory() && unaliased(path, real);
  } catch {
    return false;
  }
}

/**
 * Loads `@workspace` purpose cards and admitted `@work-kind` records from one physical directory on disk.
 *
 * - Read mandate denial (`IA-RUNTIME-MANDATE-*`) returns `{ status: 'unauthorized' }` so the caller drops the
 *   workspace silently before indexing or counting (zero existence oracle).
 * - Open/refresh errors, broken mandate admission, unadmitted `@workspace`/`@work-kind` records, duplicate live
 *   `owner.local-id`, or invalid delivery XOR return `{ status: 'incomplete' }` (fail closed, zero stale prose).
 */
export function loadWorkspaceCards(
  location: WorkspaceLoadLocation,
  options: { readonly limits?: InputLimits | undefined; readonly probe?: IdentityProbe | undefined } = {},
): WorkspaceLoadResult {
  return readWorkspaceAt(location, options, workspaceIdentity(location.root, options.probe));
}

function readWorkspaceAt(
  location: WorkspaceLoadLocation,
  options: LoadRegisteredCardsOptions,
  identity: WorkspaceIdentity | undefined,
): WorkspaceLoadResult {
  if (identity === undefined) return { status: 'incomplete' };
  const canonicalRoot = identity.real;
  if (location.requireRealRoot === true && !verifiedRoot(location.root, canonicalRoot)) {
    return { status: 'incomplete' };
  }
  if (!existsSync(join(canonicalRoot, '.ia', 'src'))) return { status: 'incomplete' };

  try {
    checkRoot(canonicalRoot, 'read', options.limits === undefined ? {} : { limits: options.limits });
  } catch (error) {
    const code = error instanceof MethodError ? error.code : undefined;
    if (code !== undefined && MANDATE_DENY_CODES.has(code)) {
      return { status: 'unauthorized' };
    }
    return { status: 'incomplete' };
  }

  let handle: ReturnType<typeof open>;
  try {
    handle = open(canonicalRoot, {
      cache: false,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    });
  } catch {
    return { status: 'incomplete' };
  }

  try {
    const within = handle.resolveScope().token;
    const snapshot = handle.snapshot({ within });

    // Any authored @workspace, public workspace-system @work-kind, or unidentified whole-file parse refusal fails this
    // workspace closed; non-public local `work-kind` words registered by another system are left untouched.
    if (
      handle.unadmitted.some(
        (entry) =>
          entry.band === 100 &&
          (entry.word === undefined ||
            entry.word === 'workspace' ||
            (entry.word === 'work-kind' &&
              (entry.identity === undefined || entry.identity.startsWith('workspace-system/')))),
      )
    ) {
      return { status: 'incomplete' };
    }

    const authoredWorkspaces = snapshot.records.filter(
      (record) => record.band === 100 && record.discriminator === 'workspace',
    );
    if (authoredWorkspaces.length === 0) return { status: 'ok', cards: [] };

    const authoredKinds = snapshot.records.filter(
      (record) => record.band === 100 && record.discriminator === 'work-kind' && record.system === 'workspace-system',
    );

    // Map each admitted authored @work-kind to its owning @workspace identity via directedView.
    const kindOwner = new Map<string, string>();
    const kindLocalId = new Map<string, string>();
    for (const kind of authoredKinds) {
      const ownerRow = handle
        .directedView(kind.identity, { within })
        .find((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'owner.workspace');
      const localId = scalarText(kind, 'owner', 'local-id')?.trim() ?? '';
      if (ownerRow === undefined || localId.length === 0 || localId.length > MAX_IDENTIFIER_LENGTH)
        return { status: 'incomplete' };
      kindOwner.set(kind.identity, ownerRow.counterpart);
      kindLocalId.set(kind.identity, localId);
    }

    // Resolve same-owner `supersede` edges among @work-kind records; cross-owner or self-supersession fails closed.
    const supersedesLocalByIdentity = new Map<string, string>();
    const supersededByLocalByIdentity = new Map<string, string>();
    for (const kind of authoredKinds) {
      const outSupersedes = handle
        .directedView(kind.identity, { within })
        .filter((row) => row.kind === 'edge' && row.direction === 'out' && row.predicate === 'supersede');
      if (outSupersedes.length > 1) return { status: 'incomplete' };
      const edge = outSupersedes[0];
      if (edge !== undefined) {
        if (edge.counterpart === kind.identity) return { status: 'incomplete' };
        if (kindOwner.get(edge.counterpart) !== kindOwner.get(kind.identity)) return { status: 'incomplete' };
        const oldLocal = kindLocalId.get(edge.counterpart);
        const newLocal = kindLocalId.get(kind.identity);
        if (oldLocal === undefined || newLocal === undefined) return { status: 'incomplete' };
        supersedesLocalByIdentity.set(kind.identity, oldLocal);
        supersededByLocalByIdentity.set(edge.counterpart, newLocal);
      }
    }

    const authoredMandates = snapshot.records.filter(
      (record) => record.band === 100 && record.discriminator === 'mandate',
    );
    const coversByWorkspace = new Map<string, Set<string>>();
    for (const mandate of authoredMandates) {
      const mandateCovers = textList(mandate, 'authority', 'covers');
      if (mandateCovers.length === 0) continue;
      const scopes = handle
        .directedView(mandate.identity, { within })
        .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'authority.scope')
        .map((row) => row.counterpart);
      for (const scopeIdentity of scopes) {
        let set = coversByWorkspace.get(scopeIdentity);
        if (set === undefined) {
          set = new Set();
          coversByWorkspace.set(scopeIdentity, set);
        }
        for (const cover of mandateCovers) set.add(cover);
      }
    }

    const rootKey = workspaceKey(canonicalRoot);
    const cards: RawWorkspaceCardInput[] = [];

    for (const workspace of authoredWorkspaces) {
      if (workspace.name.length > MAX_IDENTIFIER_LENGTH || location.id.length > MAX_IDENTIFIER_LENGTH)
        return { status: 'incomplete' };
      const purposeSections = workspace.sections.filter((section) => section.name === 'purpose');
      if (purposeSections.length > 1) return { status: 'incomplete' };

      const purposeSays = purposeSections.length === 1 ? scalarText(workspace, 'purpose', 'says') : null;
      const selectWhen = purposeSections.length === 1 ? scalarText(workspace, 'purpose', 'select-when') : null;
      const avoidWhen = purposeSections.length === 1 ? scalarText(workspace, 'purpose', 'avoid-when') : null;
      const decides = textList(workspace, 'composition', 'decides');
      const covers = [...(coversByWorkspace.get(workspace.identity) ?? [])];

      const ownKinds = authoredKinds.filter((kind) => kindOwner.get(kind.identity) === workspace.identity);
      const liveLocalIds = new Set<string>();
      const rawKinds: RawWorkKindInput[] = [];

      for (const kind of ownKinds) {
        const localId = kindLocalId.get(kind.identity)!;
        const supersededBy = supersededByLocalByIdentity.get(kind.identity) ?? null;
        const retired = supersededBy !== null;
        if (!retired) {
          if (liveLocalIds.has(localId)) return { status: 'incomplete' };
          liveLocalIds.add(localId);
        }

        const transforms = scalarText(kind, 'meaning', 'says')?.trim() ?? '';
        const answers = scalarText(kind, 'meaning', 'answers')?.trim() ?? '';
        const words = textList(kind, 'delivery', 'words');
        const artifactType = scalarText(kind, 'delivery', 'artifact-type')?.trim() ?? null;
        const artifactSet = singleRefName(kind, 'delivery', 'artifact-set');
        const destination = scalarText(kind, 'delivery', 'destination')?.trim() ?? '';
        const acceptance = scalarText(kind, 'delivery', 'acceptance')?.trim() ?? '';

        const hasWords = words.length > 0;
        const hasArtifact = artifactType !== null && artifactType.length > 0;
        if (
          hasWords === hasArtifact ||
          (hasArtifact && artifactSet === null) ||
          transforms.length === 0 ||
          destination.length === 0 ||
          acceptance.length === 0
        ) {
          return { status: 'incomplete' };
        }

        rawKinds.push({
          localId,
          recordId: kind.identity,
          transforms,
          answers,
          reads: textList(kind, 'knowledge', 'reads'),
          readRefs: refList(kind, 'knowledge', 'read-refs'),
          readSources: textList(kind, 'knowledge', 'read-sources'),
          keeps: textList(kind, 'knowledge', 'keeps'),
          keepRefs: refList(kind, 'knowledge', 'keep-refs'),
          keepSources: textList(kind, 'knowledge', 'keep-sources'),
          delivery: {
            ...(hasWords ? { words } : {}),
            ...(hasArtifact ? { artifactType } : {}),
            ...(artifactSet !== null ? { artifactSet } : {}),
            destination,
            acceptance,
          },
          supersedes: supersedesLocalByIdentity.get(kind.identity) ?? null,
          retired,
          supersededBy,
          executionAvailability: {
            available: false,
            bindingState: 'unchecked',
            mandateState: 'unchecked',
            reason: 'Destination binding and mandate checks must be verified before execution.',
          },
        });
      }

      cards.push({
        workspaceId: workspace.name,
        canonicalRoot,
        rootKey,
        locationId: location.id,
        label: location.label ?? null,
        authoredRevision: handle.authoredRevision,
        captureRevision: handle.capturedAuthoredRevision ?? null,
        purpose:
          purposeSections.length === 1
            ? {
                says: purposeSays,
                selectWhen,
                avoidWhen,
              }
            : null,
        decides,
        covers,
        workKinds: rawKinds,
      });
    }

    // Recheck the directory used for deduplication before publishing any of its cards.
    const current = workspaceIdentity(location.root, options.probe);
    if (
      current === undefined ||
      !identical(identity, current) ||
      (location.requireRealRoot && !verifiedRoot(location.root, current.real))
    ) {
      return { status: 'incomplete' };
    }
    return { status: 'ok', cards };
  } catch {
    return { status: 'incomplete' };
  } finally {
    handle.close();
  }
}

export interface LoadRegisteredCardsOptions {
  readonly launchRoot?: string | undefined;
  readonly principal?: string | undefined;
  readonly aliasRevision?: string | undefined;
  readonly limits?: InputLimits | undefined;
  readonly probe?: IdentityProbe | undefined;
}

/**
 * Loads all registered workspaces from `<IA home>/workspace-locations.json` plus an optional initialized `launchRoot`
 * (deduplicated by physical directory identity), compiling them into one `ScopedCardSet`.
 *
 * A plain-folder `launchRoot` without `.ia/src` is skipped cleanly without marking the scope incomplete.
 * Any registered row that cannot be opened, verified, or cleanly admitted withholds its data and marks
 * `scopeComplete = false, incompleteReason = 'scope-incomplete'`.
 */
export function loadRegisteredCards(home: string, options: LoadRegisteredCardsOptions = {}): ScopedCardSet {
  const registry = readRegistry(home);
  const registered: readonly RegisteredWorkspace[] = registry.workspaces;
  const requireRealRoot = registry.sourceFormat === REGISTRY_FORMAT;
  const seenIdentities: WorkspaceIdentity[] = [];
  const failedRoots = new Set<string>();
  const rawCards: RawWorkspaceCardInput[] = [];
  const unreadableWorkspaces: UnreadableWorkspaceRef[] = [];
  const isDuplicatePhysical = (id: WorkspaceIdentity): boolean =>
    seenIdentities.some((existing) => identical(existing, id));

  const collect = (location: WorkspaceLoadLocation, id: WorkspaceIdentity): void => {
    seenIdentities.push(id);
    const loaded = readWorkspaceAt(location, options, id);
    if (loaded.status === 'ok') {
      rawCards.push(...loaded.cards);
    } else if (loaded.status === 'incomplete') {
      failedRoots.add(id.real);
      unreadableWorkspaces.push(makeUnreadableRef(location.id, location.label));
    }
  };

  // Check the spelling of every format-2 row, even if it aliases a previously visited root.
  for (const row of registered) {
    const id = workspaceIdentity(row.root, options.probe);
    if (id === undefined || (requireRealRoot && !verifiedRoot(row.root, id.real))) {
      failedRoots.add(row.root);
      if (id !== undefined) failedRoots.add(id.real);
      unreadableWorkspaces.push(makeUnreadableRef(row.id, row.label));
      continue;
    }
    if (!isDuplicatePhysical(id)) collect({ ...row, requireRealRoot }, id);
  }

  // 2. Launch root (only when it holds `.ia/src` and is not already represented by a registered row).
  // Never retry a failed registration as a fresh launch card in the same snapshot.
  if (options.launchRoot !== undefined && !failedRoots.has(options.launchRoot)) {
    const launchId = workspaceIdentity(options.launchRoot, options.probe);
    if (
      launchId !== undefined &&
      !failedRoots.has(launchId.real) &&
      existsSync(join(launchId.real, '.ia', 'src')) &&
      !isDuplicatePhysical(launchId)
    ) {
      const launchLabel = basename(launchId.real) || 'workspace';
      const usedLocationIds = new Set<string>([
        // A denied registration must not change how a visible checkout is addressed.
        ...rawCards.flatMap((card) => (card.locationId === undefined ? [] : [card.locationId])),
        ...unreadableWorkspaces.map((ref) => ref.locationId),
      ]);
      const launchLocationId = slugifyLaunchLocationId(launchLabel, usedLocationIds, launchId.real);
      collect({ id: launchLocationId, root: launchId.real, label: launchLabel }, launchId);
    }
  }

  return compileCards(rawCards, {
    principal: options.principal,
    aliasRevision: options.aliasRevision,
    unreadableWorkspaces,
  });
}
