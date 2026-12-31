/**
 * `ia install`, `ia update`, `ia remove`, `ia restore`:
 * docs/specs/consumer-cli-contract/README.md §§2.8–2.11.
 *
 * One shape, one set of flags, one plan/apply rule. Without `--apply` the command plans and renders; with
 * `--apply` it plans and applies in one invocation and the installer re-checks every input between the two.
 * Planning and applying are two functions here for the reason §2.0 gives: on a terminal without `--yes`
 * the change summary is shown and one question is asked between them, and a declined answer leaves the plan
 * unapplied at exit 0. The other half of that rule — `--apply` with no terminal and no `--yes`, and `--apply --json`
 * without `--yes`, are usage errors — is enforced at parse time in consumer.ts, which is what keeps §1.2's promise
 * that an exit 2 read nothing and wrote nothing. By the time a handler runs, an unconfirmable apply is already
 * gone, so reaching the question here means the question can be both asked and answered.
 *
 * The change table is a join the renderer performs: `changes` is four arrays of package ids and nothing else, so
 * the version, digest and origin columns come from the plan's own lock, and an id in neither lock prints an em
 * dash rather than a guess.
 *
 * Sources: docs/specs/registry/README.md §§4–6. Without `--catalog` or `--offline`, `install` and `update`
 * resolve from registries. One chooser per command picks each id's registry by §4's precedence — `--registry`,
 * `IA_REGISTRY`, `.ia/registries.json`, the user's `registries.json`, the built-in default — and reads that
 * configuration once; its inputs are the host's environment and cwd, never the process's. `--offline` without
 * `--catalog` resolves from the workspace's cached archives, reaching only the requested and locked ids and their
 * dependencies (§5.4). `update` without `--to` keeps the request's range and drops only that id's pin from the
 * preference, so the newest release in range wins (§6.2). `restore`, online and without `--catalog`, asks each locked
 * package's registry whether its release was withdrawn before it re-acquires anything (§6.3). `remove` reads only
 * the lock and never chooses a registry.
 *
 * Registered host projections (docs/specs/host-registration/README.md §4, "install, update, remove"):
 * a workspace that owns a projection for a host — its `<host>-projection.json` state exists — renders the position
 * packet of its admitted records, so a change to the installed set changes the projection. `--apply` refuses before
 * anything is acquired or written when an owned projection file was edited by hand, or when the steward guard the
 * refresh would retire cannot be removed, because the refresh would refuse either, and re-renders each
 * registered projection after the install commits through `applyHostProjection`, the one writer of projection files,
 * which retires such a guard before any projection file changes and writes the receipt; the plan, and so the question
 * an apply asks, names each refresh that retires one (`retire`). MCP entries do not depend on the installed set and are
 * not touched. `restore` reinstalls the locked generation, whose admitted systems are
 * unchanged, so it neither checks nor refreshes. A refresh that fails after the install committed cannot undo the
 * install, and it is not hidden either: like `ia init --host` after initialization, the command refuses at class 3
 * with the service's code, message and file, and its next action opens "The installation is applied." before the
 * repair, so a script sees the failure and a reader sees what did happen. `ia doctor` reports the drift until then.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Base } from './bundled-base.js';
import { readBases, readCompatIndex } from './bundled-base.js';
import { gapText, recordSources } from './record-sources.js';
import {
  canonicalDistributionJson,
  commonRange,
  compareVersions,
  decodeDistributionRequests,
  DISTRIBUTION_ENGINE_VERSION,
  INSTALL_PATHS,
  languageFloor,
  lockedHostedKits,
  lockedReleases,
  satisfies,
  usageOf,
  version as exactVersion,
} from '@inventarch/db/distribution';
import type { Dependency, DistributionLock, Gap } from '@inventarch/db/distribution';
import {
  ARCHIVE_CACHE,
  applyInstallation,
  cacheArchive,
  cacheCatalogSelection,
  cachePath,
  collectionsWouldChange,
  planInstallation,
} from '@inventarch/distribution/install';
import type { InstallationPlan } from '@inventarch/distribution/install';
import type { ExpandedCollection } from '@inventarch/distribution/kit-collections';
import { intactCollections, KIT_COLLECTIONS } from '@inventarch/distribution/kit-collections';
import type { ProjectionDrift } from '@inventarch/distribution/projection';
import { legacyProjectionActions, observeProjection } from '@inventarch/distribution/projection';
import { PACKET_MARKER } from '@inventarch/runtime';
import {
  createDestinationPolicy,
  DestinationRefusedError,
  registryChooser,
  registryLocation,
  CollectionConflictError,
  resolveFromRegistries,
  restoreWithdrawals,
  unpublishedPins,
} from '@inventarch/distribution/registry';
import type { DestinationPolicy, RegistryChoice, RegistryLevel } from '@inventarch/distribution/registry';
import { resolveReleases } from '@inventarch/distribution/resolve';
import type { BundleMetadata, ReleaseCandidate } from '@inventarch/distribution/services';
import {
  cachedCandidates,
  catalogCandidates,
  planRestore,
  pruneLockRequest,
  readInstalledState,
  readWorkspaceJson,
  readWorkspaceLock,
  writeWorkOutput,
} from '@inventarch/distribution/services';
import { UsageError } from './args.js';
import type { Context, Host, Result } from './consumer.js';
import { confirm, Refusal, refusalOf, requireRoot, serviceNext } from './consumer.js';
import type { HostName } from './host-projection.js';
import {
  applyHostProjection,
  ownsGuard,
  planRetirement,
  preflightProjection,
  preflightReceipt,
  renderProjectionFor,
} from './host-projection.js';
import {
  GUARD_SCOPE,
  hostNext,
  projectedHosts,
  projectionFailure,
  projectionRepair,
  projectionRerun,
  refusedPath,
  SETTINGS,
} from './host.js';
import { codeOf } from './session.js';
import type { KitCatalogRow } from './kit-catalog.js';
import { collectKitsView } from './kit-catalog.js';
import type { SelectPromptOptions } from './prompts.js';
import { canPromptInteractively, selectPrompt } from './prompts.js';
import {
  acquirePackageArchives,
  hostedSpec,
  lockWithHosted,
  lockWithPackage,
  npmRunner,
  packageEntry,
  packageSpec,
  packageTarball,
  parseHostedArguments,
  sameLock,
  viewPackage,
} from './kits-package.js';
import type { HostedPinInput, Npm } from './kits-package.js';
import type { AdviceContext, Capabilities, SymbolName } from './render.js';
import {
  atom,
  commandFacts,
  document,
  entry,
  fieldRows,
  headerLine,
  quote,
  sectionLabel,
  truncateDigest,
  words,
} from './render.js';

export type Operation = 'install' | 'update' | 'remove' | 'restore';
/** The id grammar is `provider/name`, and a positional may pin it with `@<range>`. */
export const REQUEST = /^([a-z][a-z0-9.-]*\/[a-z][a-z0-9-]*)(?:@(.+))?$/;
/** A positional with no range asks for whatever the source offers; nothing in the tree supplies another default. */
export const ANY_VERSION = '*';

export interface Applied {
  readonly status: string;
  readonly generation: string;
  readonly counter: number;
  readonly host: string;
}
export interface ChangeRow {
  readonly kind: 'added' | 'removed' | 'updated' | 'shadowed';
  readonly id: string;
  readonly version: string;
  readonly archive: string | null;
  readonly origin: string;
}
/**
 * Registry spec §6.1: the registry that answered for one provider — its HTTPS URL or absolute directory — and the §4
 * level that chose it (`flag`, `env`, `workspace`, `user` or `default`).
 */
export interface RegistrySource {
  readonly provider: string;
  readonly base: string;
  readonly level: RegistryLevel;
}
export interface PlanView {
  readonly operation: Operation;
  readonly root: string;
  readonly plan: InstallationPlan;
  readonly rows: readonly ChangeRow[];
  readonly applied: Applied | null;
  /** Accepted withdrawn releases: bare ids from a catalog restore, `id@version` pins from a registry restore. */
  readonly withdrawn: readonly string[];
  /**
   * Registry spec §6.3: the cached `id@version` pins a restore reinstalled without asking a registry whether they were
   * withdrawn, because the built-in default registry is not provisioned.
   */
  readonly unchecked: readonly string[];
  /** The registries this command read, one per provider, sorted; empty when a catalog or the cache was the source. */
  readonly registries: readonly RegistrySource[];
  /** The exact command that would apply this plan; its `\` breaks are chosen here, not by the wrapper. */
  readonly invocation: string;
  readonly planOut: string | null;
  /** Hosts whose projection this workspace owns; `applyPlan` refreshes each after the install commits. */
  readonly refresh: readonly HostName[];
  readonly projectionFiles: readonly {
    readonly host: HostName;
    readonly files: readonly { readonly path: string; readonly action: string }[];
  }[];
  /**
   * The refreshed hosts that own a steward-guard registration an earlier release made, which their refresh retires
   * before any projection file changes; a plan lists the retirement.
   */
  readonly retire: readonly HostName[];
  /** After an apply, the refreshed hosts whose refresh retired that registration; empty before an apply. */
  readonly retired: readonly HostName[];
  /** Whether `--root` was given, so every `ia host` command printed carries it (`rootedNext`). */
  readonly rooted: boolean;
  /** The registry collections this plan expanded, which the apply records beside the lock (kit-collections.ts). */
  readonly collections: readonly ExpandedCollection[];
  /** The lock requests the apply records as the user's, so a later collection install never narrows them. */
  readonly direct: readonly string[];
  /** Whether the apply would write the collection record, `.ia/kit-collections.json`, which "Would write" then names. */
  readonly writesCollections: boolean;
}

const SYMBOL: Readonly<Record<ChangeRow['kind'], SymbolName>> = {
  added: 'added',
  removed: 'removed',
  updated: 'updated',
  shadowed: 'info',
};

/**
 * The change table's join. `changes` carries ids; every other column is looked up, and an absent value is never
 * invented.
 */
export function changeRows(plan: InstallationPlan, previous: DistributionLock | undefined): readonly ChangeRow[] {
  const rows: ChangeRow[] = [];
  // A kit a package entry names is a direct release, as a request is (contract C7b); hosted pins carry origin `hosted`.
  const installed = lockedReleases(plan.lock),
    before = previous === undefined ? [] : lockedReleases(previous),
    hostedAfter = lockedHostedKits(plan.lock),
    hostedBefore = previous === undefined ? [] : lockedHostedKits(previous);
  const direct = new Set([
    ...plan.lock.requests.map((request) => request.id),
    ...(plan.lock.entries ?? []).flatMap((entry) => (entry.kind === 'package' ? entry.kits.map((kit) => kit.id) : [])),
  ]);
  for (const kind of ['added', 'removed', 'updated', 'shadowed'] as const)
    for (const id of plan.changes[kind]) {
      const hosted = hostedAfter.find((row) => row.id === id) ?? hostedBefore.find((row) => row.id === id);
      if (hosted !== undefined && !installed.some((pkg) => pkg.id === id) && !before.some((pkg) => pkg.id === id)) {
        rows.push({ kind, id, version: hosted.version, archive: hosted.archive, origin: 'hosted' });
        continue;
      }
      const locked = installed.find((pkg) => pkg.id === id) ?? before.find((pkg) => pkg.id === id);
      const required = installed
        .filter((pkg) => pkg.dependencies.includes(id))
        .map((pkg) => pkg.id)
        .sort()[0];
      rows.push({
        kind,
        id,
        version: locked?.version ?? '—',
        archive: locked?.archive ?? null,
        origin: direct.has(id) ? 'direct' : required === undefined ? 'no longer required' : `required by ${required}`,
      });
    }
  return rows;
}

/**
 * Acquisition is the only phase that can reach class 4, so it is the only phase wrapped. A DistributionError keeps
 * its own code (§4). The service reports a transport failure — DNS, TLS, or its own 30-second timeout — as
 * IA-DIST-ARTIFACT-UNAVAILABLE naming the URL (registry spec §6.4); anything that still arrives without an IA code
 * is reported as a CLI failure at class 4 rather than relabelled with a service code the service never raised.
 *
 * The next action depends on the route the failure arrived on, because the repair does. On the catalog route the
 * archive remedy applies: retry once the host is reachable. On the registry route — the default since registry
 * discovery — a catalog remedy is wrong twice over: `--offline` without `--catalog` reads no catalog, and the failure
 * is the registry's. Registry-route failures therefore name the registry's network access, whether the failure was an
 * index, `ia-registry.json` ("Registry request …") or an artifact fetched from an HTTPS registry ("Artifact
 * request …"). The other registry failures each have their own remedy: the built-in default that is not available
 * ("The default registry …", whose message names every other source), a document over the 4 MiB bound ("Registry
 * document …", a limit a retry cannot fix, so another registry is chosen at the level that chose this one), and a
 * directory registry that lists a release whose artifact file it lacks. All of these stay class 4: remote or registry
 * content the user cannot fix in the workspace. Two registry refusals are class 3 and carry the remedy registry spec
 * §4 and §7 name for them: an unmapped provider, and a request only a licensed release satisfies.
 *
 * Every other refusal passes through with its code and class, located at the file it names when the service located
 * it (`.path`, e.g. `.ia/registries.json`), so §5's `where` is null only when there is genuinely no location.
 *
 * Each remedy names one command, one of this invocation's `Reruns`, so a retry, a repaired registry map or a deleted
 * cache file is followed by a command the user can run as printed.
 */
export type Route = 'catalog' | 'registry';
/**
 * The commands this invocation's remedies name, each spelled from its parsed arguments and runnable as printed. `again`
 * is its plan, without `--apply`, which acquires and verifies once more and applies nothing; it may still fill the
 * archive cache, and `--plan-out` writes the plan file. `restore` has no preview, so its `again` is the apply itself.
 */
export interface Reruns {
  readonly again: string;
  /** `again` without `--offline`, the one rerun that fetches a deleted cache file again; `again` itself when online. */
  readonly online: string;
  /** The same command from a local catalog: its source replaced by `--catalog <file>`, which `--registry` excludes. */
  readonly local: string;
  /** Which registry spec §4 level chose the registry: `--registry`, `IA_REGISTRY`, or the per-provider map below them. */
  readonly chosen: 'flag' | 'variable' | 'map';
  /** The same command with `--registry <url|dir>` in place of the registry the flag named. */
  readonly another: string;
  /** `update`'s: the install that has to come first, with the range `--to` named. */
  readonly install: string;
  /** `update`'s: the overview that lists the installed generation's direct requests. */
  readonly inspect: string;
  /** `install`'s: this install with `extra` ids added, so collections that share a member are expanded together. */
  readonly together?: (extra: readonly string[]) => string;
  /**
   * The update of one id from this command's source, its range repinned to `to` when given: restore's move off a
   * language base the CLI does not carry, and update's rerun with a range that admits what the records need.
   */
  readonly update?: (id: string, to?: string) => string;
}
const RETRY = (reruns: Reruns): string => `Retry "${reruns.again}" when the host is reachable.`;
const REGISTRY_RETRY = (reruns: Reruns): string =>
  `Check network access to the registry named above, then retry "${reruns.again}".`;
const DEFAULT_RETRY = (reruns: Reruns): string =>
  `Map the provider to a registry in .ia/registries.json, then run "${reruns.again}".`;
/** A limit a retry cannot fix: another registry is chosen at the level that chose this one, which outranks those below. */
function oversized(reruns: Reruns): string {
  const why = 'The registry named above serves a document over the 4 MiB limit, and retrying will not change that.';
  if (reruns.chosen === 'flag') return `${why} Run "${reruns.another}" naming another registry.`;
  if (reruns.chosen === 'variable') return `${why} Set IA_REGISTRY to another registry, then run "${reruns.again}".`;
  return `${why} Map the provider to another registry in .ia/registries.json, then run "${reruns.again}".`;
}
/** The message names the directory registry, and the release is re-added to that one. */
const INCOMPLETE_REGISTRY = /^Registry (.+) has no artifacts\//;
const INCOMPLETE = (dir: string): string =>
  `That registry directory is incomplete: it lists a release whose artifact file is missing. Re-add the release with "ia-distribution registry add --registry ${quote(dir)} --archive <file>".`;
/**
 * Registry spec §4's remedy for an unmapped provider, as `ia doctor` prints it. The exported 1.x text is unchanged; a
 * refusal names `UNMAPPED_NEXT` instead, whose one command is the rerun.
 */
export const UNMAPPED =
  "Every requested and locked package's provider needs a registry. Map the provider to an HTTPS URL or a workspace directory in .ia/registries.json, or pass --registry <url|dir>.";
const UNMAPPED_NEXT =
  "Every requested and locked package's provider needs a registry: map the provider to an HTTPS URL or a workspace directory in .ia/registries.json.";
const LICENSED = (reruns: Reruns): string =>
  `This CLI has no licensed acquisition path. Obtain the archive through its licensed channel, then install it from a local catalog with "${reruns.local}".`;
const REMOTE_LIMIT = /^(?:Remote archive|Registry document) /;
const SERVICE_CODE = /^IA-[A-Z]+-[A-Z-]+$/;
/**
 * The repair for a cached archive that does not verify: the cache holds copies, and the consumer has no verb that
 * cleans it. An `--offline` rerun reads only the cache, so the rerun is the online one, which fetches the copy again.
 */
const deleteCached = (path: string, reruns: Reruns): string =>
  `Delete ${path}, then rerun "${reruns.online}"; a published archive is fetched again from its registry or catalog.`;
function unavailable(message: string, route: Route, reruns: Reruns): string {
  if (message.startsWith('The default registry ')) return DEFAULT_RETRY(reruns);
  if (message.startsWith('Registry document ')) return oversized(reruns);
  if (message.startsWith('Registry request ')) return REGISTRY_RETRY(reruns);
  const incomplete = INCOMPLETE_REGISTRY.exec(message);
  if (incomplete !== null) return INCOMPLETE(incomplete[1]!);
  return route === 'registry' ? REGISTRY_RETRY(reruns) : RETRY(reruns);
}
/** The operator's approval of a refused private host, the only way past `IA-DIST-DESTINATION-REFUSED`. */
export const approval = ({ host, file }: DestinationRefusedError): string =>
  host === null
    ? 'Name a registry whose host has only letters, digits, dots, hyphens and underscores'
    : `Add ${host} to ${file} (or set IA_PRIVATE_REGISTRIES=${host}) if you trust this registry`;
export const approveNext = (error: DestinationRefusedError, again: string): string =>
  `${approval(error)}, then run "${again}".`;
async function acquiring<T>(run: () => Promise<T>, where: string | null, route: Route, reruns: Reruns): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const code = codeOf(error, ''),
      message = error instanceof Error ? error.message : String(error);
    // Only a service refusal (an IA code, §4) is located at the file it names. A Node error also carries `.path`, but
    // its code is not one the envelope may carry, so it is left to `refusalOf`, which reports it as IA-CLI-FAILED.
    const own = SERVICE_CODE.test(code) ? refusedPath(error) : null;
    const located = own ?? where;
    const at = located === null ? null : { path: located };
    // A refusal located at a cached archive (a corrupt cached lock pin, registry spec §5.1) is repaired by deleting it.
    const cachedFile = own !== null && own.startsWith(`${ARCHIVE_CACHE}/`) ? own : null;
    if (code === 'IA-DIST-ARTIFACT-UNAVAILABLE' || (code === 'IA-DIST-LIMIT-EXCEEDED' && REMOTE_LIMIT.test(message)))
      throw new Refusal(
        code,
        message,
        4,
        at,
        cachedFile !== null ? deleteCached(cachedFile, reruns) : unavailable(message, route, reruns),
        null,
        cachedFile === null && message.startsWith('Registry document ') && reruns.chosen === 'variable'
          ? 'reselect'
          : undefined,
      );
    if (code === '')
      throw new Refusal(
        'IA-CLI-FAILED',
        `Artifact transport failed: ${message}`,
        4,
        at,
        route === 'registry' ? REGISTRY_RETRY(reruns) : RETRY(reruns),
      );
    if (code === 'IA-DIST-REGISTRY-UNMAPPED')
      throw new Refusal(code, message, 3, at, `${UNMAPPED_NEXT} Then run "${reruns.again}".`);
    if (code === 'IA-DIST-LICENSE-REQUIRED') throw new Refusal(code, message, 3, at, LICENSED(reruns));
    if (error instanceof DestinationRefusedError)
      throw new Refusal(code, message, 3, at, approveNext(error, reruns.again));
    // A kit would move a member another installed collection still lists: expanding them together replaces both.
    if (error instanceof CollectionConflictError && reruns.together !== undefined)
      throw new Refusal(
        code,
        message,
        3,
        at,
        `Install them together with "${reruns.together(error.holders)}"; that succeeds only when one release of ${error.member} satisfies every range their releases list.`,
      );
    // A service refusal the service located keeps its code and class 3, and gains its location (§4) and the
    // rerun after the file it names is repaired.
    if (!(error instanceof Refusal) && own !== null)
      throw new Refusal(
        code,
        message,
        3,
        at,
        cachedFile !== null ? deleteCached(cachedFile, reruns) : `Fix ${own}, then rerun "${reruns.again}".`,
      );
    throw error;
  }
}
/**
 * Registry spec §5.4: `--offline` without `--catalog` resolves from the workspace cache, reaching only the ids this
 * command can need — its requests, the lock's packages and their dependencies — so an unrelated stale duplicate in
 * the cache never reaches resolution. A cached file that cannot be read is located, and its repair is to delete it:
 * the cache holds copies, and the consumer has no verb that cleans it. A cache over its bound names the directory to
 * prune before the rerun.
 */
function cached(root: string, reach: readonly string[], reruns: Reruns): readonly ReleaseCandidate<BundleMetadata>[] {
  try {
    return cachedCandidates({ root, reach });
  } catch (error) {
    const refusal = refusalOf(error),
      path = refusedPath(error);
    if (path !== null && path.startsWith(`${ARCHIVE_CACHE}/`))
      throw new Refusal(refusal.code, refusal.message, 3, { path }, deleteCached(path, reruns));
    if (refusal.code === 'IA-DIST-LIMIT-EXCEEDED')
      throw new Refusal(
        refusal.code,
        refusal.message,
        3,
        null,
        `Remove archives this workspace no longer needs from ${ARCHIVE_CACHE}/, then rerun "${reruns.again}".`,
      );
    throw error;
  }
}
/** §6.1's registry rows: one per provider and base, in provider order, so the plan reads the same on every run. */
function registrySources(choices: Iterable<RegistryChoice>): readonly RegistrySource[] {
  const unique = new Map<string, RegistrySource>();
  for (const choice of choices) {
    const base = registryLocation(choice.base);
    unique.set(`${choice.provider}\n${base}\n${choice.level}`, {
      provider: choice.provider,
      base,
      level: choice.level,
    });
  }
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...unique.values()].sort(
    (a, b) => order(a.provider, b.provider) || order(a.base, b.base) || order(a.level, b.level),
  );
}
/**
 * Remote entries are acquired one at a time before the catalog is resolved, so a failure names the artifact it was
 * reaching for rather than the file that listed it. The acquisition is the installer's own catalog admission of that
 * one entry, which caches nothing; the bytes it returns are handed to the resolution that follows, so nothing is
 * fetched twice. Nothing here decides what a catalog entry means.
 */
async function warm(
  root: string,
  entries: unknown,
  offline: boolean,
  reruns: Reruns,
  signal: AbortSignal | undefined,
  destination: DestinationPolicy | undefined,
): Promise<ReadonlyMap<string, Uint8Array>> {
  signal?.throwIfAborted();
  const held = new Map<string, Uint8Array>();
  if (offline || !Array.isArray(entries)) return held;
  for (const row of entries as readonly { readonly url?: unknown; readonly digest?: unknown }[]) {
    if (row === null || typeof row !== 'object' || typeof row.url !== 'string' || typeof row.digest !== 'string')
      continue;
    const url = row.url,
      digest = row.digest;
    const read = await acquiring(
      () => catalogCandidates({ root, entries: [{ url, digest, withdrawn: false }], signal, destination }),
      url,
      'catalog',
      reruns,
    );
    for (const [archive, content] of read.archives) held.set(archive, content);
  }
  return held;
}

export interface PlanRequest {
  readonly packageRoot?: string;
  readonly signal?: AbortSignal | undefined;
  readonly root: string;
  readonly operation: Operation;
  readonly ids: readonly string[];
  readonly requestsFile: string | undefined;
  readonly catalog: string | undefined;
  readonly offline: boolean;
  readonly to: string | undefined;
  readonly allowWithdrawn: boolean;
  readonly planOut: string | undefined;
  readonly invocation: string;
  /**
   * The commands this request's remedies name. Optional, so a 1.x request keeps its form: when absent they are spelled
   * from the request itself (`requestReruns`).
   */
  readonly reruns?: Reruns;
  /** Whether the invocation named `--root`; commands printed for a registered projection then carry it. */
  readonly rooted?: boolean;
  /** The registered projections, when the caller already found them; otherwise they are found here. */
  readonly refresh?: readonly HostName[];
  /**
   * Registry spec §4: the command's one chooser (`registryChooser`), which reads the configuration once. It is needed
   * only when registries are the source — `install` and `update` without `--catalog` or `--offline`, and `restore`
   * online without `--catalog` — and the caller builds it from the host, because this function never reads the process.
   */
  readonly choose?: ((id: string) => RegistryChoice) | undefined;
  /** Registry spec §5.1: where this command may connect, built beside the chooser (`hostDestinations`). */
  readonly destination?: DestinationPolicy | undefined;
  /**
   * Contract C7b (`dec-133`): `install --package <name>[@<version>]`, an npm package of kit archives recorded as one lock
   * entry. npm is transport only; `npm` and `env` find it, and a restore refetches its archives by digest through them.
   */
  readonly package?: string;
  readonly hosted?: readonly HostedPinInput[];
  readonly npm?: Npm;
  readonly env?: Readonly<Record<string, string | undefined>>;
}
/** A plan that resolves from registries without a chooser is a caller defect, not a user's refusal. */
function chooserOf(request: PlanRequest): (id: string) => RegistryChoice {
  if (request.choose === undefined)
    throw new Refusal(
      'IA-CLI-FAILED',
      `ia ${request.operation} resolves from registries but was given no registry chooser`,
      3,
      null,
      serviceNext('IA-CLI-FAILED', {
        command: request.operation,
        root: request.rooted === true ? request.root : undefined,
      }),
    );
  return request.choose;
}

/** A positional adds or repins one direct request; `--requests` supplies the whole set the native path reads. */
export function mergeRequests(previous: DistributionLock | undefined, ids: readonly string[]): readonly Dependency[] {
  const requests = new Map((previous?.requests ?? []).map((request) => [request.id, request.range]));
  for (const supplied of ids) {
    const match = REQUEST.exec(supplied);
    if (match === null) throw new UsageError(`Expected <provider/name>[@<range>]; got ${supplied}`);
    requests.set(match[1]!, match[2] ?? ANY_VERSION);
  }
  return [...requests].map(([id, range]) => ({ id, range })).sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * `update <id>` names one direct request. `--to` repins its range; without `--to` the request keeps its range and
 * only the preference changes (registry spec §6.2). Either way an id that is not a direct request is refused.
 */
function repin(
  previous: DistributionLock | undefined,
  id: string,
  to: string | undefined,
  reruns: Reruns,
  rooted?: string | undefined,
): readonly Dependency[] {
  if (previous === undefined)
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      'Update requires an existing installation',
      3,
      null,
      `Run "${reruns.install}" first.`,
    );
  const hosted = lockedHostedKits(previous).find((entry) => entry.id === id);
  if (hosted !== undefined) {
    const targetVersion = to !== undefined && attempt(() => exactVersion(to)) !== undefined ? to : '<version>';
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      `${id} (${hosted.version}) is pinned as a hosted kit entry rather than a registry request; replace its pin with exact version and digests`,
      3,
      { path: INSTALL_PATHS.lock },
      `Run "ia install --hosted ${quote(`${id}@${targetVersion}`)} --archive <sha256> --manifest <sha256>${rooted === undefined ? '' : ` --root ${quote(rooted)}`}" to replace the hosted kit pin.`,
    );
  }
  if (!previous.requests.some((request) => request.id === id))
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      `${id} is not a direct request of this installation`,
      3,
      null,
      `Run "${reruns.inspect}" for the installed generation and name one of its direct requests.`,
    );
  return to === undefined
    ? previous.requests
    : previous.requests.map((request) => (request.id === id ? { id, range: to } : request));
}

/**
 * Host registration spec §4: the hosts whose projection this workspace owns (`projectedHosts`), a projection `ia
 * project` wrote without a registration included. `restore` changes no admitted system, so it has none to refresh.
 */
export const registeredProjections = (root: string, operation: Operation): readonly HostName[] =>
  operation === 'restore' ? [] : projectedHosts(root);

/**
 * Host registration spec §4: `--apply` refuses before any install write when a registered projection would refuse.
 * A hand edit to an owned file is the refusal the refresh would raise (§5), so it is found here, before
 * acquisition, the saved plan or the lock is touched; the remedy is the one `ia doctor` names for it, its rerun
 * `projectionRerun`'s: `ia host <host> --apply` for a registered host, `ia project <host> --apply` for a projection
 * `ia project` wrote without a registration.
 * Missing, outdated and unowned files do not block: the refresh rewrites the first two and never touches the third.
 * A file the mechanism cannot read — an unreadable ownership state, an aliased or oversized managed file — would
 * refuse the refresh too, so it is refused here, located at that file, with the repair `ia host` names for it. So is
 * a steward-guard registration the refresh's retirement would refuse: an unreadable guard state, or a guard
 * group changed by hand; a pending host journal that refuses the retirement's plan names its own recovery. So is the
 * hook step the refresh runs (`preflightHooks`): an owned hook group deleted, changed or
 * duplicated by hand, or a recorded payload a change of hooks would need, with the repair `ia host` names.
 */
export function requireProjectionsClean(root: string, hosts: readonly HostName[], rooted: boolean): void {
  for (const host of hosts) {
    const rerun = projectionRerun(root, host);
    let drifts: readonly ProjectionDrift[];
    try {
      planRetirement(root, host);
      preflightReceipt(root, host);
      drifts = observeProjection({ root, host, artifacts: null, marker: PACKET_MARKER });
    } catch (error) {
      throw projectionFailure(error, root, host, rerun);
    }
    const changed = drifts.find((drift) => drift.drift === 'changed');
    if (changed !== undefined)
      throw new Refusal(
        'IA-DIST-LOCAL-MODIFICATION',
        `Managed file was edited by hand: ${changed.path}`,
        3,
        { path: changed.path },
        hostNext(projectionRepair(host, changed.path, rerun), host, root, rooted),
      );
    // The refresh's file plan and hook step on the current render: a generated skill refused at a populated folder of the
    // user's, a hook group changed by hand or a payload a change needs refuse here, before any install write.
    try {
      preflightProjection(root, host);
    } catch (error) {
      throw projectionFailure(error, root, host, rerun);
    }
  }
}

/**
 * The files the refresh would render for `host`, by the current records: a generated agent among them is written, never
 * previewed as a 1.x file to remove. None when the records do not render; the refresh then refuses.
 */
function renderedPaths(root: string, host: HostName): readonly string[] {
  try {
    return renderProjectionFor(root, host).files.map((file) => file.path);
  } catch {
    return [];
  }
}

/**
 * Host registration spec §4: after the install committed, a registered projection is re-rendered from the records of
 * the new generation and applied through `applyHostProjection`, which retires an owned steward guard first, re-checks
 * every file itself and writes the receipt; the retirement comes back as `retired`. A refusal comes back rather than
 * being thrown, so every registered host is attempted before the command refuses. A file the mechanism located gets
 * `ia host`'s repair for it; a held host lock names the recovery that clears a dead holder's; a CLI refusal (the
 * workspace no longer admits) keeps its own next action; anything else names the rerun, which is `projectionRerun`'s,
 * as `ia doctor` names it.
 */
function refreshed(root: string, host: HostName): Refusal | 'retired' | 'none' {
  try {
    return applyHostProjection(root, host, renderProjectionFor(root, host)).guard;
  } catch (error) {
    return projectionFailure(error, root, host, projectionRerun(root, host));
  }
}

/**
 * The installed lock is the previous state for every operation; a fresh workspace simply has none. A committed lock
 * with no active installation (a fresh clone) or one that drifted from it is what `restore` exists to repair, so for
 * `restore` those two states are no previous state at all, as the installer's own restore planning reads them
 * (apps/distribution/src/install.ts `planInstallation`). Every other operation, and every other state, still refuses.
 */
const RESTORABLE = new Set(['restore-required', 'lock-drift']);
/**
 * `update` of the language base is let through those two states as well (`moving`): a fresh clone locked on one base
 * moves to another without a restore first. Its previous state is then the committed lock, and the move is planned as a
 * restore of the new lock, the one operation the installer plans over a partial installation; `partial` says so.
 */
function installedLock(
  root: string,
  operation: Operation,
  moving: boolean,
): { readonly previous: DistributionLock | undefined; readonly partial: boolean } {
  try {
    return { previous: readInstalledState({ root }).lock, partial: false };
  } catch (error) {
    const reason = error !== null && typeof error === 'object' && 'reason' in error ? error.reason : undefined;
    if (typeof reason === 'string' && RESTORABLE.has(reason)) {
      if (operation === 'restore') return { previous: undefined, partial: true };
      if (moving) return { previous: readWorkspaceLock({ root }), partial: true };
    }
    throw error;
  }
}

/**
 * The language bases this CLI carries (`readBases`, ascending): none for a caller that names no package root (a 1.x
 * `collectPlan` request), and none for a workspace with no committed lock, which locks no base to move from or restore.
 */
function carriedBases(request: PlanRequest): readonly Base[] {
  if (request.packageRoot === undefined || !existsSync(join(request.root, INSTALL_PATHS.lock))) return [];
  return readBases(request.packageRoot);
}
/** The value, or undefined when the codec refuses it (not canonical SemVer, not a range). */
function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}
const majorOf = (value: string): number => Number(value.split('.')[0]);
/** Whether version `a` is at or above `b` (`compareVersions` orders the highest first). */
const atLeast = (a: string, b: string): boolean => compareVersions(a, b) <= 0;

/**
 * The carried bases a plan may offer for the workspace's locked language row (`offered`), by one rule: the same major
 * as the newest carried base, never below the locked version (no downgrade), admitted by the workspace's language
 * request (`^<locked version>` when it has none), and, for any base but the locked archive itself, at or above the
 * minimum the workspace's `.ia/src` records need (`languageFloor` over the shipped index). The minimum is computed only
 * when a move is possible or `naming` (an update of the base) asks for it. Undefined when the lock holds no row for the
 * carried id.
 */
interface CarriedOffer {
  readonly id: string;
  readonly locked: { readonly version: string; readonly archive: string };
  readonly range: string;
  readonly offered: readonly Base[];
  /** The bases within the range and not below the lock, before the minimum applies. */
  readonly eligible: readonly Base[];
  readonly minimum: { readonly floor: string | null; readonly gap: Gap | undefined } | undefined;
}
function carriedOffer(
  root: string,
  packageRoot: string | undefined,
  bases: readonly Base[],
  lock: DistributionLock | undefined,
  requests: readonly Dependency[],
  naming: boolean,
): CarriedOffer | undefined {
  const newest = bases.at(-1);
  if (newest === undefined || packageRoot === undefined) return undefined;
  const id = newest.pin.id,
    row = lock?.packages.find((pkg) => pkg.id === id);
  if (row === undefined) return undefined;
  // Identity is the archive: a carried archive is the version it carries, whatever the row's label says.
  const at =
    bases.find((base) => base.pin.archive === row.archive)?.pin.version ?? attempt(() => exactVersion(row.version));
  const range = requests.find((request) => request.id === id)?.range ?? `^${at ?? row.version}`;
  const eligible =
    at === undefined || majorOf(at) !== majorOf(newest.pin.version)
      ? []
      : bases.filter(
          (base) =>
            majorOf(base.pin.version) === majorOf(at) &&
            atLeast(base.pin.version, at) &&
            attempt(() => satisfies(base.pin.version, range)) === true,
        );
  let minimum: CarriedOffer['minimum'];
  if (naming || eligible.some((base) => base.pin.archive !== row.archive)) {
    const { floor, gaps } = languageFloor(usageOf(recordSources(root)), readCompatIndex(packageRoot));
    minimum = { floor, gap: gaps[0] };
  }
  const offered = eligible.filter(
    (base) =>
      base.pin.archive === row.archive ||
      (minimum !== undefined && minimum.floor !== null && atLeast(base.pin.version, minimum.floor)),
  );
  return { id, locked: { version: at ?? row.version, archive: row.archive }, range, offered, eligible, minimum };
}
/**
 * `update` of the base refuses before resolving when the workspace's records need a base above every candidate the
 * CLI carries for it: none reads them at all, or none at or above their minimum is within the range and not below the
 * lock. A lock above or outside the carried bases is left to resolution, which a registry may still answer.
 */
function requireMinimum(offer: CarriedOffer, newest: string, reruns: Reruns, update: (to: string) => string): void {
  const { id, locked, range, eligible, minimum } = offer;
  const carriedMajor =
    attempt(() => exactVersion(locked.version)) !== undefined && majorOf(locked.version) === majorOf(newest);
  if (minimum === undefined || !carriedMajor || !atLeast(newest, locked.version)) return;
  const { floor, gap } = minimum;
  const why = gap === undefined ? '' : `: ${gapText(gap)}`;
  if (floor === null)
    throw new Refusal(
      'IA-DIST-CONFLICT',
      `No ${id} base this CLI carries reads the workspace's records${why}`,
      3,
      gap === undefined ? null : { path: gap.source },
      `Fix the record the message names, then run "${reruns.again}".`,
    );
  if (eligible.some((base) => atLeast(base.pin.version, floor))) return;
  const lowest = atLeast(floor, locked.version) ? floor : locked.version;
  throw new Refusal(
    'IA-DIST-CONFLICT',
    `The workspace's records need ${id} ${floor} or later${why}; no base this CLI carries (up to ${newest}) at or above ${lowest} satisfies ${range}`,
    3,
    null,
    `Run "${update(`^${lowest}`)}" to move the workspace to a base its records can use.`,
  );
}
/**
 * `update` of the base with `--to` never plans a downgrade: a range that admits no version at or above the locked one
 * refuses before anything is resolved, naming the lock. A range the codec refuses is left to resolution.
 */
function requireNoDowngrade(offer: CarriedOffer, to: string, update: (to: string) => string): void {
  const locked = attempt(() => exactVersion(offer.locked.version));
  if (locked === undefined || attempt(() => commonRange(to, `>=${locked}`)) !== null) return;
  throw new Refusal(
    'IA-DIST-CONFLICT',
    `The range ${to} admits only ${offer.id} versions below the locked ${offer.id} ${locked}, and update never moves the base down`,
    3,
    { path: INSTALL_PATHS.lock },
    `Run "${update(`^${locked}`)}" to update within the versions at or above the lock.`,
  );
}
/**
 * No downgrade and no base below the minimum, from any origin: the bound every `inventarch/language` candidate of an
 * install or update meets, whether the CLI carries it or a registry, a catalog or the workspace cache lists it. A
 * candidate is admitted when it is the locked archive itself, or at or above the locked version and, when the
 * workspace's minimum was computed (`CarriedOffer.minimum`) and some base reads its records, at or above that minimum.
 * `refused` keeps the versions it turned away, so a resolution that then finds nothing says why (`explain`). Undefined
 * when the plan offers no carried base for a locked row: no lock, or a 1.x caller that names no package root.
 */
interface LanguageBound {
  readonly admits: (release: { readonly id: string; readonly version: string; readonly archive: string }) => boolean;
  /** `candidates` without those `admits` refuses. */
  readonly within: (
    candidates: readonly ReleaseCandidate<BundleMetadata>[],
  ) => readonly ReleaseCandidate<BundleMetadata>[];
  /**
   * A conflict that found no option for the language id after `admits` refused some version of it, as a refusal naming
   * the lock; any other error unchanged.
   */
  readonly explain: (error: unknown) => unknown;
}
function languageBound(offer: CarriedOffer | undefined, reruns: Reruns): LanguageBound | undefined {
  if (offer === undefined) return undefined;
  const locked = attempt(() => exactVersion(offer.locked.version));
  if (locked === undefined) return undefined;
  const floor = offer.minimum?.floor ?? null,
    refused = new Set<string>();
  const admits: LanguageBound['admits'] = ({ id, version, archive }) => {
    if (id !== offer.id || archive === offer.locked.archive) return true;
    const admitted = attempt(() => atLeast(version, locked) && (floor === null || atLeast(version, floor))) === true;
    if (!admitted) refused.add(version);
    return admitted;
  };
  return {
    admits,
    within: (candidates) =>
      candidates.filter(({ release }) =>
        admits({ id: release.manifest.id, version: release.manifest.version, archive: release.archiveDigest }),
      ),
    explain: (error) => {
      // Only a search that found no complete set is the bound's doing, and only when its reasons (`<id>: <ranges>`,
      // separated by ` | `) name the language id or name none (a selected base a later range excluded); a conflict
      // the search lays on other ids, or any other conflict, keeps its own message.
      const message = error instanceof Error ? error.message : String(error),
        search = /^No compatible complete release set: ?(.*)$/s.exec(message);
      const reasons = search?.[1] === undefined || search[1] === '' ? [] : search[1].split(' | ');
      if (
        refused.size === 0 ||
        codeOf(error, '') !== 'IA-DIST-CONFLICT' ||
        search === null ||
        (reasons.length > 0 && !reasons.some((reason) => reason.startsWith(`${offer.id}: `)))
      )
        return error;
      // The effective bound: the minimum when the records need more than the lock, else the lock.
      const versions = [...refused].sort((a, b) => compareVersions(b, a)),
        limit =
          floor !== null && !atLeast(locked, floor)
            ? `the minimum ${floor} the workspace's records need`
            : `the locked ${locked}`;
      return new Refusal(
        'IA-DIST-CONFLICT',
        `${message}: ${offer.id} ${versions.join(', ')} ${versions.length === 1 ? 'is' : 'are'} below ${limit}, and a plan never moves the base below the lock or that minimum`,
        3,
        { path: INSTALL_PATHS.lock },
        `The lock holds ${offer.id} ${locked}. Run "${reruns.inspect}" for the installed generation, and install a release whose range admits it.`,
      );
    },
  };
}
/** `run`'s value, or its error as `bound` explains it. */
async function heldBy<T>(bound: LanguageBound | undefined, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw bound === undefined ? error : bound.explain(error);
  }
}
/** The offered bases as resolution candidates beside `candidates`, except one whose id and version they already hold. */
function carriedCandidates(
  offer: CarriedOffer | undefined,
  candidates: readonly ReleaseCandidate<BundleMetadata>[],
): readonly ReleaseCandidate<BundleMetadata>[] {
  const extra = (offer?.offered ?? []).filter(
    (base) =>
      !candidates.some(
        ({ release }) =>
          release.manifest.id === base.pin.id &&
          (release.manifest.version === base.pin.version || release.archiveDigest === base.pin.archive),
      ),
  );
  return [
    ...candidates,
    ...extra.map((base) => ({
      release: { manifest: base.manifest, archiveDigest: base.pin.archive, manifestDigest: base.pin.manifest },
      location: `sha256:${base.pin.archive}`,
      withdrawn: false,
    })),
  ];
}
/**
 * Restore stays exact (it never rewrites the lock), so a lock on a base this CLI does not carry, that the workspace
 * cache does not hold and that the source cannot supply, refuses as the service refused it. Its next action is the
 * update that moves the workspace to a carried base, when one can be (same major, not below the lock), and otherwise a
 * CLI that carries the locked base. Any other refusal passes through unchanged.
 */
function stranded(
  error: unknown,
  row: DistributionLock['packages'][number],
  newest: string,
  reruns: Reruns,
  update: (id: string) => string,
): unknown {
  const code = codeOf(error, ''),
    message = error instanceof Error ? error.message : String(error);
  const unavailable =
    (code === 'IA-DIST-CONFLICT' && message.endsWith(`: ${row.id}@${row.version}`)) ||
    (code === 'IA-DIST-RESTORE-REQUIRED' && (message.includes(row.archive) || message.includes(`locked ${row.id}`)));
  if (!unavailable) return error;
  const at = attempt(() => exactVersion(row.version));
  const movable = at !== undefined && majorOf(at) === majorOf(newest) && atLeast(newest, at);
  return new Refusal(
    code,
    message,
    3,
    null,
    movable
      ? `This CLI does not carry ${row.id} ${row.version}, and restore never changes the lock. Run "${update(row.id)}" to preview the move to a base it carries.`
      : `This CLI carries ${row.id} up to ${newest}. Install an @inventarch/cli release that carries ${row.id} ${row.version}, then run "${reruns.again}".`,
  );
}

/**
 * The `Reruns` of a request that supplies none (a 1.x caller of this published function), spelled from its own fields
 * as `rerunsOf` spells them from the parsed arguments: `--root` when the request says it was named, the registry
 * chosen by the per-provider map, since the request carries no `--registry` value.
 */
function requestReruns(request: PlanRequest): Reruns {
  const { operation, to, root } = request;
  const apply = operation === 'restore' ? ' --apply --yes' : '';
  const spell = (
    named: Operation,
    variant: {
      readonly ids?: readonly string[];
      readonly source?: readonly string[];
      readonly online?: boolean;
      readonly to?: string;
    } = {},
  ): string => {
    const parts = [`ia ${named}`, ...(variant.ids ?? request.ids).map(quote)];
    if (named === 'install' && request.package !== undefined) parts.push('--package', quote(request.package));
    if (named === 'install' && request.hosted !== undefined)
      for (const item of request.hosted)
        parts.push('--hosted', quote(item.spec), '--archive', quote(item.archive), '--manifest', quote(item.manifest));
    const range = variant.to ?? (operation === 'update' ? to : undefined);
    if (named === 'update' && range !== undefined) parts.push('--to', quote(range));
    if (request.requestsFile !== undefined && named !== 'update') parts.push('--requests', quote(request.requestsFile));
    if (variant.source !== undefined) parts.push(...variant.source);
    else if (request.catalog !== undefined) parts.push('--catalog', quote(request.catalog));
    if (request.planOut !== undefined) parts.push('--plan-out', quote(request.planOut));
    if (variant.source === undefined && variant.online !== true && request.offline) parts.push('--offline');
    // `update` takes no --allow-withdrawn, so restore's move to a carried base names none.
    if (request.allowWithdrawn && named !== 'update') parts.push('--allow-withdrawn');
    if (request.rooted === true) parts.push('--root', quote(root));
    return parts.join(' ');
  };
  return {
    again: `${spell(operation)}${apply}`,
    online: `${spell(operation, { online: true })}${apply}`,
    local: `${spell(operation, { source: ['--catalog', '<file>'] })}${apply}`,
    chosen: 'map',
    another: `${spell(operation, { source: ['--registry', '<url|dir>'] })}${apply}`,
    install: spell('install', { ids: request.ids.map((id) => (to === undefined ? id : `${id}@${to}`)) }),
    inspect: `ia inspect${request.rooted === true ? ` --root ${quote(root)}` : ''}`,
    together: (extra) => spell('install', { ids: joined(request.ids, extra) }),
    update: (id, range) => spell('update', { ids: [id], ...(range === undefined ? {} : { to: range }) }),
  };
}

/**
 * Contract C7b: `install --package`. `npm view` names the exact version, its tarball, integrity and kits; the tarball
 * comes from npm's cache, or is downloaded within the archive limit unless offline; each kit archive is verified and
 * cached in the workspace; the lock gains the one package entry, and the installation plan installs the kits as
 * ordinary releases.
 */
async function planPackage(
  request: PlanRequest,
  previous: DistributionLock | undefined,
  reruns: Reruns,
): Promise<InstallationPlan> {
  const { again } = reruns;
  const npm = request.npm ?? npmRunner(request.env ?? {}),
    env = request.env ?? {};
  const spec = packageSpec(request.package!, again);
  const recorded = previous?.entries?.find(
    (entry): entry is Extract<typeof entry, { readonly kind: 'package' }> =>
      entry.kind === 'package' && entry.name === spec.name,
  );
  // Offline, only the version the lock already records can be installed: npm view needs the registry.
  if (request.offline && (recorded === undefined || (spec.version !== 'latest' && spec.version !== recorded.version)))
    throw new Refusal(
      'IA-DIST-RESTORE-REQUIRED',
      `--offline installs a kits package only at the version the lock records; ${spec.name}@${spec.version} needs npm view`,
      3,
      null,
      `Run "${again.replace(/ --offline\b/, '')}" with npm's registry reachable.`,
    );
  const viewed =
    request.offline && recorded !== undefined
      ? {
          name: recorded.name,
          version: recorded.version,
          integrity: recorded.integrity,
          kits: recorded.kits.map(({ id, version, archive, manifest }) => ({ id, version, archive, manifest })),
        }
      : await viewPackage(npm, spec.name, spec.version, again, request.signal);
  const { offline, signal, destination } = request;
  const tarball = await acquiring(
    () => packageTarball(npm, env, viewed, { offline, again, signal, destination }),
    null,
    'registry',
    reruns,
  );
  const { entry, archives } = packageEntry(viewed, tarball, again);
  for (const [digest, bytes] of archives) cacheArchive(request.root, bytes, digest);
  const lock = lockWithPackage(previous, entry);
  return planInstallation(
    request.root,
    sameLock(previous, lock) ? previous! : lock,
    previous === undefined ? 'install' : 'update',
  );
}

/**
 * `install --hosted <id>@<version> --archive <sha256> --manifest <sha256>`: records hosted kit pins in
 * `.ia/distributions.lock.json` under distribution engine `^0.1.3` without fetching or caching any local archive bytes.
 */
function planHosted(request: PlanRequest, previous: DistributionLock | undefined): InstallationPlan {
  const rooted = request.rooted === true ? request.root : undefined;
  const specs = (request.hosted ?? []).map((item) => hostedSpec(item, rooted));
  const seen = new Set<string>();
  for (const row of specs) {
    if (seen.has(row.id))
      throw new Refusal(
        'IA-CLI-USAGE',
        `Duplicate --hosted kit id: ${row.id}`,
        2,
        null,
        `Run "ia install --hosted ${quote(`${row.id}@${row.version}`)} --archive ${row.archive} --manifest ${row.manifest}${rooted === undefined ? '' : ` --root ${quote(rooted)}`}" specifying each hosted kit id at most once.`,
      );
    seen.add(row.id);
  }
  let lock: DistributionLock;
  try {
    lock = lockWithHosted(previous, specs);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal(
      'IA-DIST-CONFLICT',
      error instanceof Error ? error.message : String(error),
      3,
      { path: INSTALL_PATHS.lock },
      `Run "ia inspect${rooted === undefined ? '' : ` --root ${quote(rooted)}`}" to review the current installation.`,
    );
  }
  return planInstallation(
    request.root,
    sameLock(previous, lock) ? previous! : lock,
    previous === undefined ? 'install' : 'update',
  );
}

export async function collectPlan(request: PlanRequest): Promise<PlanView> {
  request.signal?.throwIfAborted();
  const { root, operation } = request;
  const reruns = request.reruns ?? requestReruns(request);
  /**
   * A file the invocation named (`--catalog`, `--requests`), read as the service reads it; one that is not there names
   * the rerun with that one value to correct, the service's code and message carried through unchanged (§4).
   */
  const supplied = (path: string, option: 'catalog' | 'requests'): unknown => {
    try {
      return readWorkspaceJson({ root, path });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (codeOf(error, '') !== 'IA-DIST-INPUT-INVALID' || !message.endsWith(`Missing input ${path}`)) throw error;
      const rerun =
        option === 'catalog' ? reruns.local : reruns.again.replace(`--requests ${quote(path)}`, '--requests <file>');
      throw new Refusal(
        'IA-DIST-INPUT-INVALID',
        message,
        3,
        null,
        `Run "${rerun}" naming an existing ${option === 'catalog' ? 'catalog' : 'requests'} file.`,
      );
    }
  };
  const bases =
    operation === 'remove' || request.package !== undefined || (request.hosted?.length ?? 0) > 0
      ? []
      : carriedBases(request);
  const newest = bases.at(-1)?.pin;
  // The update of one id from this command's source; a 1.x request's is spelled from its own fields.
  const update = reruns.update ?? requestReruns(request).update!;
  const { previous, partial } = installedLock(
    root,
    operation,
    operation === 'update' && newest !== undefined && request.ids[0] === newest.id,
  );
  let plan: InstallationPlan;
  let withdrawn: readonly string[] = [];
  let unchecked: readonly string[] = [];
  let registries: readonly RegistrySource[] = [];
  let collections: readonly ExpandedCollection[] = [];
  // The lock requests the apply records as named by the user (kit-collections.ts `named`).
  let direct: readonly string[] = [];
  const withdrawnRefusalPrefix = 'Explicit --allow-withdrawn is required for';
  if (operation === 'restore') {
    // One lock is read, and the withdrawal check and the plan both use that same object (registry spec §6.3).
    const lock = readWorkspaceLock({ root });
    // Contract C7b: a package entry's kit archives are refetched by digest into the workspace cache, from npm's cache
    // or a bounded download, so the restore below installs them as it installs every release.
    if (lock.entries !== undefined)
      await acquiring(
        () =>
          acquirePackageArchives(root, lock, {
            npm: request.npm ?? npmRunner(request.env ?? {}),
            env: request.env ?? {},
            offline: request.offline,
            again: reruns.again,
            signal: request.signal,
            destination: request.destination,
          }),
        null,
        'registry',
        reruns,
      );
    // Every published base this CLI carries restores exactly: the locked archive, when carried, is cached from the CLI's
    // own verified bytes, so no registry or catalog has to supply it.
    const locked = newest === undefined ? undefined : lock.packages.find((row) => row.id === newest.id);
    const base = locked === undefined ? undefined : bases.find((carried) => carried.pin.archive === locked.archive);
    if (locked !== undefined && base !== undefined) {
      if (locked.manifest !== base.pin.manifest || locked.version !== base.pin.version)
        throw new Refusal(
          'IA-DIST-INPUT-INVALID',
          'The locked bundled base manifest or version differs from its verified archive',
          3,
          { path: INSTALL_PATHS.lock },
          `Restore the exact portable lock from source control, then run "${reruns.again}".`,
        );
      cacheArchive(root, base.bytes, base.pin.archive);
    }
    // A locked base the CLI does not carry and the cache does not hold can come only from the source.
    const uncarried =
      locked !== undefined && base === undefined && !existsSync(join(root, cachePath(locked.archive)))
        ? locked
        : undefined;
    try {
      if (request.catalog === undefined && !request.offline) {
        const choose = chooserOf(request);
        const restored = await acquiring(
          async () => {
            const asked = await restoreWithdrawals(root, lock, choose, request.signal, request.destination);
            unchecked = asked.unchecked;
            return planRestore({
              root,
              signal: request.signal,
              destination: request.destination,
              lock,
              offline: false,
              allowWithdrawn: request.allowWithdrawn,
              withdrawnRefusalPrefix,
              withdrawn: asked.withdrawn,
            });
          },
          null,
          'registry',
          reruns,
        );
        plan = restored.plan;
        withdrawn = restored.withdrawn;
        // The registries asked: every locked package's except an unpublished cached pin, which no registry lists, and a
        // cached pin whose registry is the unprovisioned default, which was not asked (§6.3).
        const unpublished = unpublishedPins(root, lock),
          unasked = new Set(unchecked);
        registries = registrySources(
          lock.packages
            .filter((pkg) => !unpublished.has(pkg.id) && !unasked.has(`${pkg.id}@${pkg.version}`))
            .map((pkg) => choose(pkg.id)),
        );
      } else {
        const entries = request.offline ? undefined : supplied(request.catalog!, 'catalog');
        const held = await warm(root, entries, request.offline, reruns, request.signal, request.destination);
        const restored = await acquiring(
          () =>
            planRestore({
              root,
              signal: request.signal,
              destination: request.destination,
              lock,
              offline: request.offline,
              allowWithdrawn: request.allowWithdrawn,
              withdrawnRefusalPrefix,
              ...(request.offline ? {} : { catalog: entries, held }),
            }),
          request.catalog ?? null,
          'catalog',
          reruns,
        );
        plan = restored.plan;
        withdrawn = restored.withdrawn;
      }
    } catch (error) {
      throw uncarried === undefined ? error : stranded(error, uncarried, newest!.version, reruns, update);
    }
  } else if (request.package !== undefined) {
    plan = await planPackage(request, previous, reruns);
  } else if ((request.hosted?.length ?? 0) > 0) {
    plan = planHosted(request, previous);
  } else if (operation === 'remove') {
    plan = planInstallation(
      root,
      pruneLockRequest({ lock: readWorkspaceLock({ root }), id: request.ids[0]! }),
      'remove',
    );
  } else {
    const updated = operation === 'update' ? request.ids[0]! : undefined;
    let requests =
      updated !== undefined
        ? repin(previous, updated, request.to, reruns, request.rooted === true ? root : undefined)
        : request.requestsFile === undefined
          ? mergeRequests(previous, request.ids)
          : decodeDistributionRequests(supplied(request.requestsFile, 'requests'));
    // The ids the command names: update's id; install's positionals; for a --requests file, the ids whose request is
    // new or whose range changed, since an unchanged request changes nothing.
    const named =
      updated !== undefined
        ? [updated]
        : request.requestsFile === undefined
          ? request.ids.map((supplied) => REQUEST.exec(supplied)![1]!)
          : requests
              .filter(
                (dependency) =>
                  !previous?.requests.some((prior) => prior.id === dependency.id && prior.range === dependency.range),
              )
              .map((dependency) => dependency.id);
    // A range the user typed is theirs: an update names one only with --to.
    direct = updated !== undefined && request.to === undefined ? [] : named;
    // The carried bases this plan may offer beside its source's releases, so a workspace locked on a base moves to a
    // newer carried one when a kit's range or an update of the base asks for it, cold or warm, offline or online.
    const naming = newest !== undefined && updated === newest.id;
    const offer = carriedOffer(root, request.packageRoot, bases, previous, requests, naming);
    if (naming && offer !== undefined && request.to !== undefined)
      requireNoDowngrade(offer, request.to, (to) => update(offer.id, to));
    if (naming && offer !== undefined) requireMinimum(offer, newest.version, reruns, (to) => update(offer.id, to));
    // Every source's language candidates are held to the same bound as the carried ones: never below the lock or the
    // workspace's minimum.
    const bound = languageBound(offer, reruns),
      within = bound?.within ?? ((candidates: readonly ReleaseCandidate<BundleMetadata>[]) => candidates);
    let choices: readonly ReleaseCandidate<BundleMetadata>[];
    // A catalog's bytes, held until the selection resolved from them qualifies as one closure.
    let catalogBytes: ReadonlyMap<string, Uint8Array> | undefined;
    if (request.catalog !== undefined) {
      const entries = supplied(request.catalog, 'catalog');
      const held = await warm(root, entries, request.offline, reruns, request.signal, request.destination);
      const read = await acquiring(
        () =>
          catalogCandidates({
            root,
            entries,
            offline: request.offline,
            signal: request.signal,
            destination: request.destination,
            held,
          }),
        request.catalog,
        'catalog',
        reruns,
      );
      catalogBytes = read.archives;
      choices = carriedCandidates(offer, within(read.candidates));
    } else if (request.offline) {
      choices = carriedCandidates(
        offer,
        within(
          cached(
            root,
            [...requests.map((dependency) => dependency.id), ...(previous?.packages ?? []).map((pkg) => pkg.id)],
            reruns,
          ),
        ),
      );
    } else {
      // Registry spec §5: metadata selection, then only the selected archives are fetched and verified. Only the ids the
      // command names are looked up (§5.1). Any other locked package whose exact archive is cached answers for itself, so
      // no registry is asked about it.
      const choose = chooserOf(request);
      // Each installed collection's recorded members (both sides' for one whose identity is unknown), so re-installing
      // a collection replaces them rather than conflicting with them.
      const recorded = operation === 'install' ? intactCollections(root) : { collections: [], unknown: [], named: [] };
      const collectionMembers = new Map<string, readonly string[]>([
        ...recorded.collections.map((row) => [row.id, row.members.map((member) => member.id)] as const),
        ...recorded.unknown.map((row) => [row.id, row.members] as const),
      ]);
      // The requests an earlier command named: those the record keeps as named, and any no recorded collection lists,
      // which no collection's expansion can have left (a lost record leaves its requests compared as strings, as before).
      const listed = new Set([...collectionMembers.values()].flat());
      const earlier = [
        ...recorded.named,
        ...(previous?.requests ?? []).map((dependency) => dependency.id).filter((id) => !listed.has(id)),
      ];
      const resolution = await heldBy(bound, () =>
        acquiring(
          () =>
            resolveFromRegistries({
              allowKits: operation === 'install',
              collectionMembers,
              direct: earlier,
              root,
              requests,
              engine: DISTRIBUTION_ENGINE_VERSION,
              previous,
              preferredExcept: updated,
              named,
              choose,
              signal: request.signal,
              destination: request.destination,
              extra: (offer?.offered ?? []).map((base) => ({
                release: {
                  manifest: base.manifest,
                  archiveDigest: base.pin.archive,
                  manifestDigest: base.pin.manifest,
                },
                bytes: base.bytes,
              })),
              admits: bound?.admits,
            }),
          null,
          'registry',
          reruns,
        ),
      );
      requests = resolution.expandedRequests ?? requests;
      // A holder whose shared member this install narrowed still accepts where it lands, so its row is recorded again at
      // the new pin, with its own version and registry; left alone, the record merge would drop it as re-pinned, and the
      // next install would no longer see its constraint.
      const holders = new Set(resolution.sharedHolders ?? []);
      collections = [
        ...(resolution.expandedCollections ?? []),
        ...recorded.collections
          .filter((row) => holders.has(row.id))
          .map(({ id, version, registry, members }) => ({
            id,
            version,
            registry,
            members: members.map((member) => member.id),
          })),
      ];
      choices = resolution.candidates;
      registries = registrySources(resolution.sources.values());
      // A collection the command named is not a request; every other id it named, and every earlier one, is.
      direct = [...new Set([...direct, ...earlier])].filter((id) => !collections.some((row) => row.id === id));
    }
    // An update drops its own package from the preference, so a repinned range is not held to the old choice and an
    // unchanged range takes the newest release in it (registry spec §6.2).
    const preference =
      updated !== undefined && previous !== undefined
        ? { ...previous, packages: previous.packages.filter((pkg) => pkg.id !== updated) }
        : previous;
    request.signal?.throwIfAborted();
    const { lock } = await heldBy(bound, () =>
      resolveReleases(requests, choices, DISTRIBUTION_ENGINE_VERSION, preference),
    );
    // A selected carried base is cached from the CLI's verified bytes, as a selected registry archive is, so the plan
    // reads it where every installation reads its archives.
    const chosen = lock.packages.find((pkg) => pkg.id === offer?.id);
    const carried = offer?.offered.find((base) => base.pin.archive === chosen?.archive);
    if (carried !== undefined) cacheArchive(root, carried.bytes, carried.pin.archive);
    // The catalog's selected archives are cached only now, once the selection qualifies as one closure: a dependent
    // archive is judged with its dependencies, and a selection that refuses leaves nothing the catalog supplied cached.
    const fromCatalog = catalogBytes;
    if (fromCatalog !== undefined)
      await acquiring(async () => cacheCatalogSelection(root, lock, fromCatalog), request.catalog!, 'catalog', reruns);
    plan = planInstallation(root, lock, partial ? 'restore' : operation);
  }
  request.signal?.throwIfAborted();
  const planOut =
    request.planOut === undefined
      ? null
      : writeWorkOutput({
          root,
          path: request.planOut,
          content: () => Buffer.from(canonicalDistributionJson(plan)),
          refusal: 'A saved plan is written to a new file under .ia/work/',
        });
  const refresh = request.refresh ?? registeredProjections(root, operation);
  const { projectionFiles, retire } = projectionPlanInfo(root, refresh);
  return {
    operation,
    root,
    plan,
    rows: changeRows(plan, previous),
    applied: null,
    withdrawn,
    unchecked,
    registries,
    invocation: request.invocation,
    planOut,
    refresh,
    projectionFiles,
    retire,
    retired: [],
    rooted: request.rooted ?? false,
    collections,
    direct,
    writesCollections: collectionsWouldChange(plan, collections, direct),
  };
}

/**
 * Projection preview metadata for `refresh`: per-host legacy projection actions and hosts with a steward guard that
 * refresh will retire. Shared between `collectPlan` and `ia kit remove`.
 */
export function projectionPlanInfo(
  root: string,
  refresh: readonly HostName[],
): {
  readonly projectionFiles: PlanView['projectionFiles'];
  readonly retire: readonly HostName[];
} {
  return {
    projectionFiles: refresh.map((host) => ({
      host,
      files: legacyProjectionActions(root, host, PACKET_MARKER, renderedPaths(root, host)),
    })),
    retire: refresh.filter((host) => ownsGuard(root, host)),
  };
}

/**
 * Refreshes every registered host projection after an installation commit, returning hosts whose legacy steward guard
 * was retired. A refused refresh throws class 3 with "The installation is applied." prefixed to the first host repair.
 */
export function refreshHostProjections(root: string, refresh: readonly HostName[]): readonly HostName[] {
  const results = refresh.map((host) => [host, refreshed(root, host)] as const);
  const refused = results.flatMap(([, result]) => (result instanceof Refusal ? [result] : []));
  const [first] = refused;
  if (first !== undefined) {
    const count =
      refused.length > 1 ? ` ${refused.length} registered host projections were not refreshed; this is the first.` : '';
    throw new Refusal(first.code, first.message, 3, first.where, `The installation is applied.${count} ${first.next}`);
  }
  return results.flatMap(([host, result]) => (result === 'retired' ? [host] : []));
}

/**
 * §2.8's apply, separated from its plan so §2.0's question can sit between them. `collectPlan`
 * never writes installation state; this is the only call in the consumer that does, and `applyInstallation`
 * re-runs the installer's own staleness check before it writes anything. Host registration spec §4 then refreshes
 * each registered projection; that writes only the projection's own files and state, never installation state. A
 * refused refresh is class 3 naming the first refusal, and the count when more than one host refused (file comment).
 */
export function applyPlan(view: PlanView): PlanView {
  const installed: PlanView = {
    ...view,
    applied: applyInstallation(view.plan, { collections: view.collections, named: view.direct }) as Applied,
  };
  return { ...installed, retired: refreshHostProjections(installed.root, view.refresh) };
}

/**
 * The `--json` envelope: `{version: 1, command, plan, applied?, refresh?, retire?, retired?, registries?,
 * withdrawn?, unchecked?, planOut?}`.
 *
 * - `plan` is the planner's own value, unchanged.
 * - `registries` (registry spec §6.1) is present only when registries were the source: one `{provider, base, level}`
 *   per provider, sorted by provider, then base. `base` is the HTTPS URL or the absolute directory; `level` is the §4
 *   level that chose it, `flag`, `env`, `workspace`, `user` or `default`. For `restore` it names the registries asked
 *   whether a locked release was withdrawn. A package's registry is the entry for its provider.
 * - `withdrawn` lists the withdrawn releases `--allow-withdrawn` accepted, and its entries differ by source: a catalog
 *   restore names bare package ids, as it always has; a registry restore names `id@version` pins (§6.3).
 * - `unchecked` lists the cached `id@version` pins a restore reinstalled without asking whether they were withdrawn,
 *   because their registry is the built-in default and it is not provisioned (§6.3). `registries` leaves it out.
 */
export function planEnvelope(view: PlanView): unknown {
  return {
    version: 1,
    command: view.operation,
    plan: view.plan,
    // `applied` is applyInstallation's return, its `host: 'pending'` literal included.
    ...(view.applied === null ? {} : { applied: view.applied }),
    // Host registration spec §4: the registered projections an apply refreshes, those whose refresh retires the
    // steward guard first, and after an apply those whose refresh retired it.
    ...(view.refresh.length === 0 ? {} : { refresh: view.refresh, projectionFiles: view.projectionFiles }),
    ...(view.retire.length === 0 ? {} : { retire: view.retire }),
    ...(view.retired.length === 0 ? {} : { retired: view.retired }),
    ...(view.registries.length === 0 ? {} : { registries: view.registries }),
    ...(view.withdrawn.length === 0 ? {} : { withdrawn: view.withdrawn }),
    ...(view.unchecked.length === 0 ? {} : { unchecked: view.unchecked }),
    ...(view.planOut === null ? {} : { planOut: view.planOut }),
  };
}

const headerBlock = (view: PlanView, caps: Capabilities): readonly string[] => [
  ...headerLine(
    'Plan',
    view.operation,
    [
      { text: `format ${view.plan.formatVersion}`, column: 23 },
      { text: `engine ${view.plan.engine}`, column: 35 },
      { text: `digest ${truncateDigest(view.plan.digest, caps.ascii)}`, column: 51 },
    ],
    caps,
  ),
  ...headerLine('Root', view.root, [], caps),
  ...registryLines(view, caps),
];
/**
 * Registry spec §6.1: one "Registry" row per base, naming the level that chose it and the providers it answered for,
 * so every package in the change table can be traced to the registry it came from.
 */
function registryLines(view: PlanView, caps: Capabilities): readonly string[] {
  const rows = new Map<
    string,
    { readonly base: string; readonly level: RegistryLevel; readonly providers: string[] }
  >();
  for (const source of view.registries) {
    const key = `${source.base}\n${source.level}`;
    const row = rows.get(key) ?? { base: source.base, level: source.level, providers: [] };
    row.providers.push(source.provider);
    rows.set(key, row);
  }
  return [...rows.values()].flatMap((row) =>
    headerLine('Registry', row.base, [{ text: `for ${row.providers.join(', ')} (${row.level})` }], caps),
  );
}
const changesBlock = (view: PlanView, caps: Capabilities): readonly string[] => {
  const { changes } = view.plan;
  const counts = `${changes.added.length} added, ${changes.removed.length} removed, ${changes.updated.length} updated, ${changes.shadowed.length} shadowed.`;
  return [
    sectionLabel('Changes', caps),
    ...(view.rows.length === 0
      ? entry(
          [words('No package changes; the resolved set already matches the lock.')],
          { depth: 1, symbol: 'info' },
          caps,
        )
      : fieldRows(
          view.rows.map((row) => ({
            symbol: SYMBOL[row.kind],
            label: row.id,
            value: [
              atom(row.version),
              atom(row.archive === null ? 'sha256 —' : `sha256 ${truncateDigest(row.archive, caps.ascii)}`, null, 2),
              atom(row.origin, null, 2),
            ],
          })),
          { depth: 1 },
          caps,
        )),
    ...entry([words(counts, 'dim')], { depth: 1 }, caps),
  ];
};
/** The warning prints the accepted releases as the source named them: bare ids from a catalog, `id@version` from a registry. */
const withdrawnBlocks = (view: PlanView, caps: Capabilities): readonly (readonly string[])[] => [
  ...(view.withdrawn.length === 0
    ? []
    : [
        entry(
          [words(`Withdrawn releases accepted with --allow-withdrawn: ${view.withdrawn.join(', ')}.`)],
          { depth: 1, symbol: 'warning' },
          caps,
        ),
      ]),
  ...(view.unchecked.length === 0
    ? []
    : [
        entry(
          [
            words(
              `The default registry is not available, so no registry was asked whether these cached releases were withdrawn: ${view.unchecked.join(', ')}.`,
            ),
          ],
          { depth: 1, symbol: 'warning' },
          caps,
        ),
      ]),
];
/** The closed path set, which is what makes "only install state" a checkable claim rather than a promise. */
const wouldWriteBlocks = (view: PlanView, caps: Capabilities): readonly (readonly string[])[] => {
  const { plan } = view;
  const paths = [
    ...lockedReleases(plan.lock).map((pkg) => `${INSTALL_PATHS.store}/${pkg.archive}/`),
    `${INSTALL_PATHS.generations}/${plan.pointer.generation}/`,
    INSTALL_PATHS.lock,
    INSTALL_PATHS.active,
    ...(view.writesCollections ? [KIT_COLLECTIONS] : []),
  ];
  return [
    [
      sectionLabel('Would write', caps),
      ...paths.flatMap((path) => entry([[atom(path, 'cyan', 0)]], { depth: 1, symbol: 'info' }, caps)),
    ],
    entry([words('Authored sources under .ia/src are not touched.')], { depth: 1 }, caps),
    ...projectionsBlocks(view, caps),
  ];
};

/**
 * Host registration spec §4: the plan says which registered projections the apply re-renders, and which of those
 * refreshes first retire the steward guard an earlier release registered, with what that leaves unguarded.
 */
const projectionsBlocks = (view: PlanView, caps: Capabilities): readonly (readonly string[])[] =>
  view.refresh.length === 0
    ? []
    : [
        entry(
          [
            words(
              `Registered host projections (${view.refresh.join(', ')}) are refreshed after apply${
                view.retire.length === 0
                  ? ''
                  : `; the refresh first retires the steward guard registered in ${SETTINGS} (${view.retire.join(', ')})`
              }.`,
            ),
          ],
          { depth: 1, symbol: 'info' },
          caps,
        ),
        ...view.projectionFiles.flatMap(({ host, files }) =>
          files.map(({ path, action }) =>
            entry(
              [words(`${host}: ${path}  ${action}${action === 'foreign' ? ' (left in place)' : ''}`)],
              { depth: 1, symbol: action === 'remove' ? 'removed' : 'info' },
              caps,
            ),
          ),
        ),
        ...(view.retire.length === 0 ? [] : [entry([words(GUARD_SCOPE)], { depth: 1, symbol: 'info' }, caps)]),
      ];
/**
 * What an applied plan says about hosts. `applied.host` is applyInstallation's literal and is never presented as
 * configured: with no registered projection the installer's host state is "not reported"; with one, the line
 * names what this command refreshed — a refused refresh never reaches here — and points at doctor for the rest.
 */
const hostLine = (view: PlanView): string =>
  view.refresh.length === 0
    ? 'Host state is not reported by the installer; run "ia doctor" for it.'
    : `Registered host projections (${view.refresh.join(', ')}) were refreshed${
        view.retired.length === 0
          ? ''
          : `, and the steward guard an earlier release registered was retired first (${view.retired.join(', ')})`
      }; run "ia doctor" for host state.`;

export function renderPlan(view: PlanView, caps: Capabilities, supplied?: string, advice?: AdviceContext): string {
  const blocks: (readonly string[])[] = [
    headerBlock(view, caps),
    view.applied === null
      ? entry([words('This is a preview. Nothing has been written.')], { depth: 1 }, caps)
      : entry(
          [
            words(
              `Installed generation ${truncateDigest(view.applied.generation, caps.ascii)}, counter ${view.applied.counter}.`,
            ),
            words(hostLine(view)),
          ],
          { depth: 1, symbol: 'success' },
          caps,
        ),
    changesBlock(view, caps),
    ...withdrawnBlocks(view, caps),
    ...(view.applied === null ? wouldWriteBlocks(view, caps) : []),
    ...(view.planOut === null
      ? []
      : [
          entry(
            [[...words('Plan saved to', null, 0), atom(view.planOut, 'cyan', 1)]],
            { depth: 1, symbol: 'info' },
            caps,
          ),
        ]),
    entry(
      view.applied === null
        ? [
            ...commandFacts(
              'Apply with "',
              `${view.invocation} --apply --yes`,
              '".',
              3,
              caps,
              [view.root, supplied],
              advice,
            ),
            words(`Save the plan for review with --plan-out .ia/work/${view.operation}-plan.json.`),
          ]
        : [words('Run "ia validate" to check the installed workspace, or "ia doctor" for the installed state.')],
      { depth: 0, symbol: 'step' },
      caps,
    ),
  ];
  return document(blocks, { leadingBlank: true });
}

/** §2.0's one question, asked once and only where an answer can arrive. */
export const CONFIRMATION = 'Apply these changes? [y/N] ';
/**
 * The change summary §2.0 requires the question to show: what the preview shows about what would change, without
 * the preview's "nothing has been written" note or its next-action footer, because the question *is* the action.
 * It is the same blocks the preview builds, so a column the preview prints and this one does not cannot exist.
 */
export const renderSummary = (view: PlanView, caps: Capabilities): string =>
  document(
    [
      headerBlock(view, caps),
      changesBlock(view, caps),
      ...withdrawnBlocks(view, caps),
      ...wouldWriteBlocks(view, caps),
    ],
    {
      leadingBlank: true,
    },
  );
/**
 * A declined question is an answer, not a failure: §2.0 asked, the user said no, and the command reports
 * that and exits 0. The summary was on stderr, so what stdout carries is the outcome and the way to get the other
 * one. `--plan-out` was already written, because a declined apply is exactly the plan-only run §2.8 describes.
 */
export const renderDeclined = (view: PlanView, caps: Capabilities, supplied?: string, advice?: AdviceContext): string =>
  document(
    [
      entry([words('Nothing was applied.')], { depth: 0, symbol: 'info' }, caps),
      entry(
        commandFacts('Apply with "', `${view.invocation} --apply --yes`, '".', 3, caps, [view.root, supplied], advice),
        { depth: 0, symbol: 'step' },
        caps,
      ),
    ],
    { leadingBlank: true },
  );

/**
 * The invocation is rebuilt from the parsed arguments, so the printed command is the one that was understood. A
 * remedy's variant names another operation over its own ids, replaces the source (`--registry`, `--catalog`,
 * `--offline`) with the one the remedy asks for, or keeps the source online without `--offline`.
 */
function invocationOf(
  context: Context,
  operation: Operation,
  variant: {
    readonly ids?: readonly string[];
    readonly source?: readonly string[];
    readonly online?: boolean;
    readonly to?: string;
  } = {},
): string {
  const { args } = context;
  const parts = [`ia ${operation}`, ...(variant.ids ?? args.positionals).map(quote)];
  const value = (name: string): void => {
    const given = args.value(name);
    if (given !== undefined) parts.push(`--${name}`, quote(given));
  };
  if (operation === 'update' && variant.to !== undefined) parts.push('--to', quote(variant.to));
  else if (operation === 'update') value('to');
  if (operation === 'install') {
    value('package');
    const hosted = args.list('hosted'),
      archives = args.list('archive'),
      manifests = args.list('manifest');
    for (let index = 0; index < hosted.length; index += 1) {
      parts.push('--hosted', quote(hosted[index]!));
      if (archives[index] !== undefined) parts.push('--archive', quote(archives[index]!));
      if (manifests[index] !== undefined) parts.push('--manifest', quote(manifests[index]!));
    }
  }
  if (operation !== 'update') value('requests');
  if (variant.source === undefined) {
    value('registry');
    value('catalog');
  } else parts.push(...variant.source);
  value('plan-out');
  if (variant.source === undefined && variant.online !== true && args.flag('offline')) parts.push('--offline');
  // `update` takes no --allow-withdrawn, so restore's move to a carried base names none.
  if (args.flag('allow-withdrawn') && operation !== 'update') parts.push('--allow-withdrawn');
  value('root');
  return parts.join(' ');
}
/** The commands this invocation's remedies name, spelled once from what the parser understood. */
function rerunsOf(context: Context, operation: Operation): Reruns {
  const { args, host } = context;
  // `restore` has no preview: its rerun is the apply, confirmed, as every printed apply is.
  const apply = operation === 'restore' ? ' --apply --yes' : '';
  const to = args.value('to'),
    root = args.value('root');
  return {
    again: `${invocationOf(context, operation)}${apply}`,
    online: `${invocationOf(context, operation, { online: true })}${apply}`,
    local: `${invocationOf(context, operation, { source: ['--catalog', '<file>'] })}${apply}`,
    chosen: args.value('registry') !== undefined ? 'flag' : host.env['IA_REGISTRY'] ? 'variable' : 'map',
    another: `${invocationOf(context, operation, { source: ['--registry', '<url|dir>'] })}${apply}`,
    install: invocationOf(context, 'install', {
      ids: args.positionals.map((id) => (to === undefined ? id : `${id}@${to}`)),
    }),
    inspect: `ia inspect${root === undefined ? '' : ` --root ${quote(root)}`}`,
    together: (extra) => invocationOf(context, 'install', { ids: joined(args.positionals, extra) }),
    update: (id, range) =>
      invocationOf(context, 'update', { ids: [id], ...(range === undefined ? {} : { to: range }) }),
  };
}
/** The ids a command named, then each of `extra` whose id none of them names (`acme/b` is named by `acme/b@1`). */
const joined = (named: readonly string[], extra: readonly string[]): readonly string[] => [
  ...named,
  ...extra.filter((id) => !named.some((given) => given === id || given.startsWith(`${id}@`))),
];

/**
 * Registry spec §4: the one chooser a command builds, from the host rather than the process, so every verb that
 * reports or uses registry routing (`install`, `update`, `restore`, `doctor`) picks the same base for an id. A
 * relative `--registry` or `IA_REGISTRY` directory is the caller's (`host.cwd`), and the user file is found from the
 * host's environment: `IA_CONFIG_HOME`, else the per-OS directory under the home `os.homedir()` would use —
 * `USERPROFILE` on Windows, `HOME` elsewhere — and, when that variable is unset, `os.homedir()` itself. Construction
 * reads nothing: the configuration is read on first use, once per command.
 */
export function hostRegistryChooser(
  host: Pick<Host, 'env' | 'cwd'>,
  root: string,
  flag?: string,
): (id: string) => RegistryChoice {
  return registryChooser({ root, cwd: host.cwd, ...operatorSources(host, flag) });
}
function operatorSources(host: Pick<Host, 'env'>, flag: string | undefined) {
  const home = (process.platform === 'win32' ? host.env['USERPROFILE'] : host.env['HOME']) || undefined;
  return {
    env: host.env,
    platform: process.platform,
    ...(home === undefined ? {} : { home }),
    ...(flag === undefined ? {} : { flag }),
  };
}
/** Registry spec §5.1: the one destination policy a command builds, from the same operator sources as its chooser. */
export const hostDestinations = (host: Pick<Host, 'env' | 'resolve'>, flag?: string): DestinationPolicy =>
  createDestinationPolicy({ ...operatorSources(host, flag), resolve: host.resolve });

export type DistributePromptSelect = <T>(options: SelectPromptOptions<T>) => Promise<T | null>;

export interface RunDistributeOptions {
  readonly select?: DistributePromptSelect | undefined;
}

function cancelledInstallResult(caps: Capabilities): Result {
  return {
    exitCode: 0,
    stdout: document([entry([words('Cancelled. Nothing was changed.')], { depth: 0, symbol: 'info' }, caps)], {
      leadingBlank: true,
    }),
    stderr: '',
  };
}

/**
 * Interactive catalog picker for bare `ia install` on an eligible TTY. Presents entries from the offline catalog on
 * stderr and previews the selected kit or package without ever writing installation state.
 */
export async function runInteractiveInstall(
  context: Context,
  select: DistributePromptSelect = selectPrompt,
): Promise<Result> {
  const { args, caps, host } = context;
  const root = requireRoot(context),
    rooted = args.value('root') !== undefined;
  const catalog = args.value('catalog'),
    offline = args.flag('offline'),
    registry = args.value('registry');
  const env = registry !== undefined ? { ...host.env, IA_REGISTRY: registry } : host.env;
  const view = collectKitsView({ root, env, cwd: host.cwd });
  if (view.catalog.length === 0) {
    return {
      exitCode: 0,
      stdout: document(
        [
          entry(
            [words('No kits found in the local catalog. Nothing was changed.')],
            { depth: 0, symbol: 'info' },
            caps,
          ),
        ],
        { leadingBlank: true },
      ),
      stderr: '',
    };
  }

  const picked = await select<KitCatalogRow>({
    title: 'Select a kit or package to preview',
    subtitle: `Workspace: ${root}`,
    items: view.catalog.map((item) => ({
      value: item,
      label: item.version !== null ? `${item.id}@${item.version}` : item.id,
      hint: `[${item.origin}] ${item.summary}`,
      badge: item.installed ? 'installed' : item.kind,
    })),
    caps,
    env: host.env,
    write: host.interaction.write,
    signal: host.signal,
  });
  if (picked === null) {
    host.signal?.throwIfAborted();
    return cancelledInstallResult(caps);
  }

  const isPackage = picked.kind === 'package';
  const pkgSpec = isPackage
    ? picked.installSpec.startsWith('--package ')
      ? picked.installSpec.slice('--package '.length).trim()
      : picked.id
    : undefined;
  const effectiveIds = isPackage ? [] : [picked.installSpec];
  const effectiveOffline =
    !isPackage && picked.origin === 'cache' && catalog === undefined && registry === undefined ? true : offline;
  const effectiveCatalog = isPackage ? undefined : catalog;
  const effectiveRegistry = isPackage ? undefined : registry;

  const invocationParts = [
    'ia install',
    ...(pkgSpec !== undefined ? ['--package', quote(pkgSpec)] : effectiveIds.map(quote)),
    ...(effectiveRegistry !== undefined ? ['--registry', quote(effectiveRegistry)] : []),
    ...(effectiveCatalog !== undefined ? ['--catalog', quote(effectiveCatalog)] : []),
    ...(effectiveOffline ? ['--offline'] : []),
    ...(args.value('root') !== undefined ? ['--root', quote(args.value('root')!)] : []),
  ];
  const invocation = invocationParts.join(' ');
  const refresh = registeredProjections(root, 'install');
  const planned = await collectPlan({
    ...(pkgSpec === undefined ? {} : { package: pkgSpec }),
    npm: npmRunner(host.env),
    env: host.env,
    packageRoot: host.packageRoot,
    signal: host.signal,
    root,
    operation: 'install',
    ids: effectiveIds,
    requestsFile: undefined,
    catalog: effectiveCatalog,
    offline: effectiveOffline,
    to: undefined,
    allowWithdrawn: false,
    planOut: undefined,
    invocation,
    rooted,
    refresh,
    choose: hostRegistryChooser(host, root, effectiveRegistry),
    destination: hostDestinations(host, effectiveRegistry),
  });
  return { exitCode: 0, stdout: renderPlan(planned, caps, args.value('root'), host), stderr: '' };
}

export function runDistribute(
  operation: Operation,
  options?: RunDistributeOptions,
): (context: Context) => Promise<Result> {
  return async (context: Context): Promise<Result> => {
    const { args, caps, host, json } = context;
    const catalog = args.value('catalog'),
      offline = args.flag('offline'),
      registry = args.value('registry');
    const hostedKits =
      operation === 'install'
        ? parseHostedArguments(args.list('hosted'), args.list('archive'), args.list('manifest'), args.value('root'))
        : [];
    const kitsPackage = operation === 'install' ? args.value('package') : undefined;
    if (
      operation === 'install' &&
      args.positionals.length === 0 &&
      args.value('requests') === undefined &&
      kitsPackage === undefined &&
      hostedKits.length === 0
    ) {
      const bareBlocked = args.flag('apply') || args.flag('yes') || args.value('plan-out') !== undefined;
      if (
        bareBlocked ||
        !canPromptInteractively({
          stdinTTY: host.interaction.interactive,
          stdoutTTY: host.stdout.isTTY,
          env: host.env,
          json,
        })
      ) {
        throw new UsageError(
          'Expected <id>[@<range>]..., --requests <file>, --package <name>[@<version>], or --hosted <id>@<version>',
        );
      }
      return runInteractiveInstall(context, options?.select ?? selectPrompt);
    }
    const root = requireRoot(context),
      rooted = args.value('root') !== undefined;
    const choose = operation === 'remove' ? undefined : hostRegistryChooser(host, root, registry);
    // Host registration spec §4: a registered projection that would refuse is refused before any install write —
    // before acquisition, the saved plan and the question too, so nothing is fetched for an apply that cannot finish.
    const refresh = registeredProjections(root, operation);
    if (args.flag('apply')) requireProjectionsClean(root, refresh, rooted);
    const planned = await collectPlan({
      ...(kitsPackage === undefined ? {} : { package: kitsPackage }),
      ...(hostedKits.length === 0 ? {} : { hosted: hostedKits }),
      npm: npmRunner(host.env),
      env: host.env,
      packageRoot: host.packageRoot,
      signal: host.signal,
      root,
      operation,
      ids: args.positionals,
      requestsFile: args.value('requests'),
      catalog,
      offline,
      to: args.value('to'),
      allowWithdrawn: args.flag('allow-withdrawn'),
      planOut: args.value('plan-out'),
      invocation: invocationOf(context, operation),
      reruns: rerunsOf(context, operation),
      rooted,
      refresh,
      choose,
      destination: hostDestinations(host, registry),
    });
    const rendered = (view: PlanView): Result =>
      json
        ? { exitCode: 0, stdout: JSON.stringify(planEnvelope(view)) + '\n', stderr: '' }
        : { exitCode: 0, stdout: renderPlan(view, caps, args.value('root'), host), stderr: '' };
    host.signal?.throwIfAborted();
    if (!args.flag('apply')) return rendered(planned);
    // §2.0. Parsing has already refused every `--apply` whose question could not be asked or answered —
    // no terminal, or `--json` — so the only two states left here are "answer it" and "`--yes` says skip it".
    // A declined answer therefore cannot occur under `--json`, which is why there is no JSON shape for one.
    if (!args.flag('yes') && !(await confirm(host.interaction, renderSummary(planned, caps), CONFIRMATION)))
      return { exitCode: 0, stdout: renderDeclined(planned, caps, args.value('root'), host), stderr: '' };
    host.signal?.throwIfAborted();
    return rendered(applyPlan(planned));
  };
}
