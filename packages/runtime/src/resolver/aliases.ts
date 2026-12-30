/**
 * Personal, scoped, confirmed, reversible phrase-to-target aliases (`<IA home>/intent-aliases.json`).
 *
 * - Approving an alias requires explicit confirmation (`confirmed: true`).
 * - Collisions are checked strictly within the caller's visible `ScopedCardSet` (zero existence oracle).
 * - Resolution validates every approved alias against live visible cards, surfacing `superseded`, `ambiguous`,
 *   or `stale` invalidations cleanly instead of silently redirecting or leaking hidden targets.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MethodError } from '../method/errors.js';
import { takeFolderLock } from '../method/folder-lock.js';
import { formatDisplayTarget } from './cards.js';
import { lobbyNormalize, normalizePosixPath, sha256Digest } from './score.js';
import { ALIAS_LOCK_FILE, ALIAS_STORE_FILE, ALIAS_STORE_FORMAT } from './types.js';
import type {
  AliasEntry,
  AliasProposal,
  AliasStoreData,
  InvalidatedAlias,
  ScopedCardSet,
  WorkKindCard,
  WorkspacePurposeCard,
} from './types.js';

export class AliasError extends MethodError {
  readonly claimants?: readonly string[];
  constructor(message: string, code: string, claimants?: readonly string[]) {
    super(message, code);
    this.name = 'AliasError';
    if (claimants !== undefined) this.claimants = Object.freeze([...claimants]);
  }
}

export const aliasStorePath = (home: string): string => join(home, ALIAS_STORE_FILE);

export function aliasRevisionOf(entries: readonly AliasEntry[]): string {
  if (entries.length === 0) return 'aliases:none';
  return sha256Digest(
    entries
      .map(
        (entry) =>
          `${entry.id}:${entry.normalizedPhrase}:${entry.target.canonicalRoot ?? ''}:${entry.target.workspaceId}:${entry.target.localId ?? ''}:${entry.status}`,
      )
      .sort()
      .join('|'),
  );
}

function normalizeEntry(
  raw: AliasProposal & { readonly status?: 'approved'; readonly approvedAt?: string },
  fallbackId: string,
): AliasEntry {
  const phrase = String(raw.phrase);
  const normalizedPhrase = lobbyNormalize(phrase);
  return Object.freeze({
    id: raw.id ?? fallbackId,
    phrase,
    normalizedPhrase,
    target: Object.freeze({
      canonicalRoot: raw.target.canonicalRoot ? normalizePosixPath(raw.target.canonicalRoot) : null,
      rootKey: raw.target.rootKey ?? null,
      workspaceId: String(raw.target.workspaceId),
      localId: raw.target.localId ?? null,
    }),
    status: 'approved' as const,
    approvedAt: raw.approvedAt ?? new Date().toISOString(),
    origin: raw.origin ?? 'user-confirmed-correction',
    targetRevision: raw.targetRevision ?? null,
  });
}

function computeMinNextId(entries: readonly AliasEntry[], storedNextId?: number): number {
  let next =
    typeof storedNextId === 'number' && Number.isSafeInteger(storedNextId) && storedNextId >= 1 ? storedNextId : 1;
  for (const existing of entries) {
    const match = /^alias-(\d+)$/.exec(existing.id);
    if (match !== null) next = Math.max(next, Number(match[1]) + 1);
  }
  return next;
}

function validateAndApprove(
  entries: AliasEntry[],
  proposal: AliasProposal,
  scopedCardSet: ScopedCardSet,
  options: { readonly confirmed?: boolean; readonly now?: Date },
  nextIdBox: { value: number },
): AliasEntry {
  if (options.confirmed !== true) {
    throw new AliasError(
      'Alias approval requires explicit confirmation (confirmed: true).',
      'IA-RESOLVER-ALIAS-UNCONFIRMED',
    );
  }
  const normalized = lobbyNormalize(proposal.phrase);
  if (normalized.length === 0) {
    throw new AliasError('Alias phrase must contain at least one alphanumeric token.', 'IA-RESOLVER-ALIAS-INVALID');
  }
  const visibleWorkspaceIds = new Set(scopedCardSet.cards.map((card) => card.workspaceId));
  const visibleRoots = new Set(scopedCardSet.cards.map((card) => card.canonicalRoot));
  const existingVisible = entries.filter((entry) => {
    if (entry.status !== 'approved' || entry.normalizedPhrase !== normalized) return false;
    if (!visibleWorkspaceIds.has(entry.target.workspaceId)) return false;
    if (entry.target.canonicalRoot !== null && !visibleRoots.has(entry.target.canonicalRoot)) return false;
    return true;
  });
  const targetRoot = proposal.target.canonicalRoot ? normalizePosixPath(proposal.target.canonicalRoot) : null;
  const targetLocalId = proposal.target.localId ?? null;
  const sameTarget = existingVisible.find(
    (entry) =>
      entry.target.workspaceId === proposal.target.workspaceId &&
      entry.target.localId === targetLocalId &&
      (targetRoot === null || entry.target.canonicalRoot === null || entry.target.canonicalRoot === targetRoot),
  );
  const conflicts = existingVisible.filter(
    (entry) =>
      entry.target.workspaceId !== proposal.target.workspaceId ||
      entry.target.localId !== targetLocalId ||
      (targetRoot !== null && entry.target.canonicalRoot !== null && entry.target.canonicalRoot !== targetRoot),
  );
  if (conflicts.length > 0) {
    const claimants = conflicts.map((conflict) =>
      conflict.target.localId !== null
        ? `${conflict.target.workspaceId}#${conflict.target.localId}`
        : conflict.target.workspaceId,
    );
    throw new AliasError(
      `Alias "${proposal.phrase}" is already claimed in visible scope by: ${claimants.join(', ')}`,
      'IA-RESOLVER-ALIAS-COLLISION',
      claimants,
    );
  }
  if (sameTarget !== undefined) {
    return sameTarget;
  }
  const assignedNum = Math.max(nextIdBox.value, computeMinNextId(entries));
  const entry = normalizeEntry(
    {
      ...proposal,
      approvedAt: (options.now ?? new Date()).toISOString(),
    },
    `alias-${assignedNum}`,
  );
  nextIdBox.value = Math.max(assignedNum + 1, computeMinNextId([...entries, entry]));
  entries.push(entry);
  return entry;
}

export interface AliasStore {
  readonly format: typeof ALIAS_STORE_FORMAT;
  readonly entries: readonly AliasEntry[];
  revision(): string;
  approve(
    proposal: AliasProposal,
    scopedCardSet: ScopedCardSet,
    options?: { readonly confirmed?: boolean; readonly now?: Date },
  ): AliasEntry;
  revoke(idOrPhrase: string): AliasEntry | null;
}

/** In-memory personal alias store mirroring `<IA home>/intent-aliases.json` semantics. */
export function createAliasStore(
  initialAliases: readonly (AliasProposal & { readonly status?: 'approved'; readonly approvedAt?: string })[] = [],
): AliasStore {
  const entries: AliasEntry[] = initialAliases.map((alias, index) =>
    normalizeEntry({ ...alias, approvedAt: alias.approvedAt ?? '2026-12-29T00:00:00.000Z' }, `alias-${index + 1}`),
  );
  const nextIdBox = { value: computeMinNextId(entries) };

  return {
    format: ALIAS_STORE_FORMAT,
    get entries() {
      return entries;
    },
    revision(): string {
      return aliasRevisionOf(entries);
    },
    approve(proposal, scopedCardSet, options = {}): AliasEntry {
      return validateAndApprove(entries, proposal, scopedCardSet, options, nextIdBox);
    },
    revoke(idOrPhrase: string): AliasEntry | null {
      const normalized = lobbyNormalize(idOrPhrase);
      const index = entries.findIndex(
        (entry) => entry.id === idOrPhrase || (normalized.length > 0 && entry.normalizedPhrase === normalized),
      );
      if (index === -1) return null;
      return entries.splice(index, 1)[0] ?? null;
    },
  };
}

function malformed(path: string, why: string): AliasError {
  return new AliasError(`${path} is not a personal alias store: ${why}`, 'IA-RESOLVER-ALIAS-INVALID');
}

/** Reads `<IA home>/intent-aliases.json`, or returns an empty store when absent. */
export function readAliasStore(home: string): AliasStoreData {
  const path = aliasStorePath(home);
  if (!existsSync(path)) {
    return Object.freeze({
      format: ALIAS_STORE_FORMAT,
      revision: 'aliases:none',
      nextId: 1,
      aliases: Object.freeze([]),
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw malformed(path, error instanceof Error ? error.message : String(error));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw malformed(path, 'not a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['format'] !== ALIAS_STORE_FORMAT) {
    throw malformed(path, `unknown format ${JSON.stringify(obj['format'])}`);
  }
  if (!Array.isArray(obj['aliases'])) {
    throw malformed(path, 'aliases must be an array');
  }
  const aliases: AliasEntry[] = [];
  for (let index = 0; index < obj['aliases'].length; index += 1) {
    const raw = obj['aliases'][index];
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw malformed(path, `aliases[${index}] is not an object`);
    }
    const row = raw as Record<string, unknown>;
    const target = row['target'];
    if (
      typeof row['id'] !== 'string' ||
      typeof row['phrase'] !== 'string' ||
      target === null ||
      typeof target !== 'object' ||
      Array.isArray(target)
    ) {
      throw malformed(path, `aliases[${index}] is missing required fields`);
    }
    const targetObj = target as Record<string, unknown>;
    if (typeof targetObj['workspaceId'] !== 'string' || targetObj['workspaceId'].length === 0) {
      throw malformed(path, `aliases[${index}].target.workspaceId must be a non-empty string`);
    }
    const canonicalRoot =
      typeof targetObj['canonicalRoot'] === 'string' ? normalizePosixPath(targetObj['canonicalRoot']) : null;
    const rootKey = typeof targetObj['rootKey'] === 'string' ? targetObj['rootKey'] : null;
    const localId = typeof targetObj['localId'] === 'string' ? targetObj['localId'] : null;
    aliases.push(
      Object.freeze({
        id: row['id'],
        phrase: row['phrase'],
        normalizedPhrase: lobbyNormalize(row['phrase']),
        target: Object.freeze({
          canonicalRoot,
          rootKey,
          workspaceId: targetObj['workspaceId'],
          localId,
        }),
        status: 'approved' as const,
        approvedAt: typeof row['approvedAt'] === 'string' ? row['approvedAt'] : '2026-12-29T00:00:00.000Z',
        origin: typeof row['origin'] === 'string' ? row['origin'] : 'user-confirmed-correction',
        targetRevision: typeof row['targetRevision'] === 'string' ? row['targetRevision'] : null,
      }),
    );
  }
  const storedNextId =
    typeof obj['nextId'] === 'number' && Number.isSafeInteger(obj['nextId']) && obj['nextId'] >= 1
      ? obj['nextId']
      : undefined;
  return Object.freeze({
    format: ALIAS_STORE_FORMAT,
    revision: aliasRevisionOf(aliases),
    nextId: computeMinNextId(aliases, storedNextId),
    aliases: Object.freeze(aliases),
  });
}

function withAliasLock<T>(home: string, run: () => T): T {
  mkdirSync(home, { recursive: true });
  const lock = join(home, ALIAS_LOCK_FILE);
  takeFolderLock(
    lock,
    () =>
      new AliasError(
        `${lock} is held by another IA process; wait for it to finish, or remove ${lock} if no IA process is running`,
        'IA-RESOLVER-ALIAS-LOCKED',
      ),
  );
  try {
    return run();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // Leave removal failure without hiding the action result.
    }
  }
}

function writeAliasFileUnlocked(home: string, aliases: readonly AliasEntry[], nextId?: number): AliasStoreData {
  const path = aliasStorePath(home);
  const data: AliasStoreData = Object.freeze({
    format: ALIAS_STORE_FORMAT,
    revision: aliasRevisionOf(aliases),
    nextId: computeMinNextId(aliases, nextId),
    aliases: Object.freeze([...aliases]),
  });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return data;
}

/** Atomically writes `<IA home>/intent-aliases.json` under the alias store lock (`0600`). */
export function writeAliasStore(home: string, aliases: readonly AliasEntry[], nextId?: number): AliasStoreData {
  return withAliasLock(home, () => writeAliasFileUnlocked(home, aliases, nextId));
}

/** Atomically validates and persists a confirmed personal alias into `<IA home>/intent-aliases.json`. */
export function approveAliasFile(
  home: string,
  proposal: AliasProposal,
  scopedCardSet: ScopedCardSet,
  options: { readonly confirmed?: boolean; readonly now?: Date } = {},
): AliasEntry {
  return withAliasLock(home, () => {
    const current = readAliasStore(home);
    const mutable = [...current.aliases];
    const nextIdBox = { value: computeMinNextId(mutable, current.nextId) };
    const added = validateAndApprove(mutable, proposal, scopedCardSet, options, nextIdBox);
    writeAliasFileUnlocked(home, mutable, nextIdBox.value);
    return added;
  });
}

/** Atomically revokes an alias by id or phrase from `<IA home>/intent-aliases.json`. */
export function revokeAliasFile(home: string, idOrPhrase: string): AliasEntry | null {
  return withAliasLock(home, () => {
    const current = readAliasStore(home);
    const mutable = [...current.aliases];
    const normalized = lobbyNormalize(idOrPhrase);
    const index = mutable.findIndex(
      (entry) => entry.id === idOrPhrase || (normalized.length > 0 && entry.normalizedPhrase === normalized),
    );
    if (index === -1) return null;
    const [removed] = mutable.splice(index, 1);
    writeAliasFileUnlocked(home, mutable, computeMinNextId(current.aliases, current.nextId));
    return removed ?? null;
  });
}

export interface ResolvedAliasMatch {
  readonly card: WorkspacePurposeCard;
  readonly kind: WorkKindCard | null;
  readonly entry: AliasEntry;
}

export interface DetailedInvalidatedAlias extends InvalidatedAlias {
  readonly replacementCard?: WorkspacePurposeCard | undefined;
  readonly replacementKind?: WorkKindCard | undefined;
  readonly claimantTargets?: readonly ResolvedAliasMatch[] | undefined;
}

export interface AliasResolutionResult {
  readonly validMatches: readonly ResolvedAliasMatch[];
  readonly invalidated: readonly DetailedInvalidatedAlias[];
}

/** Validate matching approved aliases against the caller's live visible `ScopedCardSet`. */
export function resolveAliases(
  requestText: string,
  scopedCardSet: ScopedCardSet,
  aliases: readonly AliasEntry[] = [],
): AliasResolutionResult {
  const input = ` ${lobbyNormalize(requestText)} `;
  const approved = aliases.filter((alias) => alias.status === 'approved');
  const matchedEntries = approved.filter((alias) => {
    const phrase = alias.normalizedPhrase || lobbyNormalize(alias.phrase);
    return phrase.length > 0 && input.includes(` ${phrase} `);
  });
  if (matchedEntries.length === 0) return { validMatches: [], invalidated: [] };

  // Whole-phrase subsumption matching Personal Lobby semantics.
  const surviving = matchedEntries.filter((hit) => {
    const phrase = hit.normalizedPhrase || lobbyNormalize(hit.phrase);
    return !matchedEntries.some((other) => {
      const otherPhrase = other.normalizedPhrase || lobbyNormalize(other.phrase);
      return otherPhrase !== phrase && ` ${otherPhrase} `.includes(` ${phrase} `);
    });
  });

  const byPhrase = new Map<string, AliasEntry[]>();
  for (const entry of surviving) {
    const phrase = entry.normalizedPhrase || lobbyNormalize(entry.phrase);
    const group = byPhrase.get(phrase) ?? [];
    group.push(entry);
    byPhrase.set(phrase, group);
  }

  const validMatches: ResolvedAliasMatch[] = [];
  const invalidated: DetailedInvalidatedAlias[] = [];

  for (const [, group] of byPhrase) {
    const resolvedTargets: ResolvedAliasMatch[] = [];
    let sawSuperseded: {
      readonly phrase: string;
      readonly replacement: string;
      readonly card: WorkspacePurposeCard;
      readonly kind: WorkKindCard;
    } | null = null;
    let sawStale = false;

    for (const entry of group) {
      const target = entry.target;
      const matchingCards = scopedCardSet.cards.filter((card) => {
        if (card.workspaceId !== target.workspaceId) return false;
        if (target.canonicalRoot !== null && normalizePosixPath(target.canonicalRoot) !== card.canonicalRoot) {
          return false;
        }
        if (target.rootKey !== null && target.rootKey !== card.rootKey) return false;
        return true;
      });

      if (matchingCards.length === 0) {
        sawStale = true;
        continue;
      }
      if (matchingCards.length > 1) {
        for (const card of matchingCards) resolvedTargets.push({ card, kind: null, entry });
        continue;
      }

      const card = matchingCards[0]!;
      if (card.isPlaceholder) {
        sawStale = true;
        continue;
      }

      if (target.localId !== null) {
        const kind = card.workKinds.find((candidate) => candidate.key.localId === target.localId);
        if (kind === undefined) {
          const replacement = card.workKinds.find(
            (candidate) => !candidate.retired && candidate.supersedes === target.localId,
          );
          if (replacement !== undefined) {
            sawSuperseded = {
              phrase: entry.phrase,
              replacement: formatDisplayTarget(replacement.key, scopedCardSet.duplicateWorkspaceIds, card.label),
              card,
              kind: replacement,
            };
          } else {
            sawStale = true;
          }
          continue;
        }
        if (kind.retired) {
          const replacement =
            (kind.supersededBy !== null
              ? card.workKinds.find((candidate) => !candidate.retired && candidate.key.localId === kind.supersededBy)
              : undefined) ??
            card.workKinds.find((candidate) => !candidate.retired && candidate.supersedes === target.localId);
          if (replacement !== undefined) {
            sawSuperseded = {
              phrase: entry.phrase,
              replacement: formatDisplayTarget(replacement.key, scopedCardSet.duplicateWorkspaceIds, card.label),
              card,
              kind: replacement,
            };
          } else {
            sawStale = true;
          }
          continue;
        }
        resolvedTargets.push({ card, kind, entry });
      } else {
        resolvedTargets.push({ card, kind: null, entry });
      }
    }

    if (sawSuperseded !== null) {
      invalidated.push({
        phrase: sawSuperseded.phrase,
        reason: 'superseded',
        visibleReplacement: sawSuperseded.replacement,
        replacementCard: sawSuperseded.card,
        replacementKind: sawSuperseded.kind,
      });
    } else if (resolvedTargets.length > 1) {
      const claimants = [
        ...new Set(
          resolvedTargets.map((item) =>
            formatDisplayTarget(
              item.kind !== null
                ? item.kind.key
                : {
                    canonicalRoot: item.card.canonicalRoot,
                    rootKey: item.card.rootKey,
                    locationId: item.card.locationId,
                    workspaceId: item.card.workspaceId,
                    localId: null,
                  },
              scopedCardSet.duplicateWorkspaceIds,
              item.card.label,
            ),
          ),
        ),
      ];
      invalidated.push({
        phrase: group[0]!.phrase,
        reason: 'ambiguous',
        visibleClaimants: claimants,
        claimantTargets: resolvedTargets,
      });
    } else if (resolvedTargets.length === 0 && sawStale) {
      invalidated.push({
        phrase: group[0]!.phrase,
        reason: 'stale',
        visibleReplacement: null,
      });
    } else if (resolvedTargets.length === 1) {
      validMatches.push(resolvedTargets[0]!);
    }
  }

  return { validMatches, invalidated };
}
