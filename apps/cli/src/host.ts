/**
 * `ia host`: docs/specs/host-registration/README.md §4.
 *
 * One verb owns the managed host set of §4: the MCP entry and the workspace projection, plus the context element
 * §4's gate keeps unselected. It plans by default and never writes while planning — the payload's location is
 * computed, not created. `--apply` materializes the embedded payload once per user (§3), re-plans every
 * sub-transaction against the verified payload, then applies them in order — mcp, projection — and removal runs them in
 * reverse (§4). No cross-file atomicity is claimed (§6): a rerun converges, and a pending journal refuses naming its
 * recovery. Nothing here reports that a server answered or a hook ran; `applied.observed` is always false.
 *
 * The projection is the position packet's consumer rendering, and `ia host` registers no steward guard. The projection
 * element lists instead the retirement of a guard an earlier release registered, which `applyHostProjection`
 * (host-projection.ts) performs before any projection file changes, the owned 1.x steward files it deletes and the
 * foreign files it leaves. `ia project` (project.ts) plans and applies that element alone, through the same planner
 * (`projectionElement`), re-plan (`replanProjection`) and writer, and its file rows (`projectionFileRows`).
 *
 * The plan asks the mechanisms themselves. `planHostFor` plans against the payload apply will materialize, described
 * from the pin without reading it (`expectedHostCache`), so a conflict in the preview is the service's own refusal —
 * its code and message unchanged (contract §4) — and is the refusal apply would raise.
 *
 * The apply reads the join receipts before it writes anything, refusing ones it cannot read, and once every element is
 * applied it records the host's join from the committed registration (`joinHost`): the installed-implementation catalog
 * of the payload it names, at the workspace's authored revision. A removal drops it (`leaveHost`). The plan and the
 * envelope do not change; `ia doctor` reports the join.
 */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { lifecycleProfile } from '@inventarch/workspace-runtime/lifecycle-profile';
import type { HostCacheTarget, HostPlan } from '@inventarch/distribution/host';
import { hostVerifier } from '@inventarch/distribution/host-observe';
import type { HostVerifier } from '@inventarch/distribution/host-observe';
import { bootstrapRow, hostRow, WORKSPACE_HOSTS, workspaceRow } from '@inventarch/distribution/hosts';
import { recoverInstallation } from '@inventarch/distribution/install';
import { recoverGuardRegistration } from '@inventarch/distribution/guard-registration';
import { recoverLifecycleRegistration } from '@inventarch/distribution/lifecycle-registration';
import {
  applyHost,
  assertHostRegistrationIdle,
  expectedHostCache,
  HOST_REGISTRATION,
  planHost,
  planHostFor,
  recoverHost,
} from '@inventarch/distribution/host';
import {
  assertHomeOutsideWorkspace,
  hostPayloadPath,
  materializeHostPayload,
  readHostPin,
} from '@inventarch/distribution/host-home';
import { joinHost, JOINS, leaveHost, readJoins } from '@inventarch/distribution/implementations';
import { assertIaHomeUsable } from '@inventarch/distribution/ia-home';
import { readMaterializedPlugin } from '@inventarch/distribution/plugin-home';
import type { ProjectionAction } from '@inventarch/distribution/projection';
import type { HookAction } from '@inventarch/distribution/guard-registration';
import type { HostOutput, UnsupportedRow } from '@inventarch/runtime';
import { parseArguments, UsageError } from './args.js';
import { findCommand } from './commands.js';
import { discoverRoot, iaHomeOf } from './discovery.js';
import { displayFix } from './fix.js';
import { homeSrcRemedy, hostHome, located } from './home-remedy.js';
import type { Context, Result } from './consumer.js';
import { confirm, Interrupted, Refusal, refusalOf, requireRoot } from './consumer.js';
import { sessionGate } from './profile.js';
import type { HookCache, HostName } from './host-projection.js';
import {
  applyHostProjection,
  notTaken,
  planFiles,
  planHookStep,
  planRetirement,
  renderProjectionFor,
} from './host-projection.js';
import type { HostAction, HostMatrixRow } from './host-status.js';
import { collectHostMatrix, hostStatusEnvelope, renderHostMatrix } from './host-status.js';
import type { SelectPromptOptions } from './prompts.js';
import { canPromptInteractively, selectPrompt } from './prompts.js';
import { codeOf } from './session.js';
import { hasWorkspaceSource, shipsPackage } from './workspace-state.js';
import type { Capabilities, Field, SymbolName } from './render.js';
import {
  atom,
  blockSymbolWidth,
  commandFacts,
  document,
  entry,
  fieldRows,
  headerLine,
  indentOf,
  quote,
  safeRootAdvice,
  sectionLabel,
  truncateDigest,
  words,
} from './render.js';
import { runUserHost } from './user-host.js';
import { marketplaceRecorded } from './marketplace-record.js';
import { runCommitHost } from './committed-host.js';

/** The installation, not the workspace, is at fault; `ia doctor` names the channel a reinstall goes through. */
const DAMAGED =
  'The ia installation is damaged; run "ia doctor" for its install channel and reinstall @inventarch/cli through it, so assets/host travels with it.';

/** §4's elements. `ia host` registers no steward guard any more, so none is `hooks`. */
export type ElementId = 'mcp' | 'context' | 'projection';
/**
 * The four capabilities, plus `absent` for a removal row whose element this workspace does not own: claiming
 * `registered` for something that is not there would be a false report.
 */
export type Capability = 'registered' | 'not selected' | 'unsupported by host' | 'refused' | 'absent';
export interface Conflict {
  readonly code: string;
  readonly path: string;
  readonly reason: string;
  /** What a hook-registration refusal needs to name its own recovery (`hookRepair`). */
  readonly hook?: HookRefusal;
  /** The user's skill folder a generated skill would move into (`folderRepair`). */
  readonly folder?: string;
}
export interface Element {
  readonly id: ElementId;
  /**
   * The plan actions. `none` is an element with nothing to do: the unselected context element, or a removal of an
   * element this workspace does not own.
   */
  readonly action: 'create' | 'update' | 'unchanged' | 'remove' | 'refused' | 'none';
  readonly paths: readonly string[];
  readonly capability: Capability;
  readonly conflict: Conflict | null;
  /**
   * The projection's per-file actions. `remove` includes each 1.x steward file the state owns; `foreign` is a
   * `.claude/agents/*.md` file it does not own, marked or not: listed and never touched, so it is not a conflict.
   */
  readonly files?: readonly ProjectionAction[];
  /** The projection's guard retirement: `retire` when the apply first removes a steward-guard registration it owns. */
  readonly guard?: 'retire' | 'none';
  /** The projection's hook groups (claude): what the apply does to each authored `@hook`'s group. */
  readonly hooks?: readonly HookAction[];
  /** The authored records the host does not take, each with the reason (an unregistered hook included). */
  readonly unsupported?: readonly UnsupportedRow[];
}
export interface HostView {
  readonly root: string;
  readonly host: HostName;
  readonly remove: boolean;
  readonly release: string;
  readonly home: string;
  readonly elements: readonly Element[];
  readonly undo: string;
  /** The exact command that applies this plan, rebuilt from the parsed arguments. */
  readonly invocation: string;
  /** Elements whose ownership state existed when planned; it decides which remedy a modified entry names. */
  readonly owned: ReadonlySet<ElementId>;
  /** Whether `--root` was given: every `ia host` command a next action names then carries it (`rootedNext`). */
  readonly rooted: boolean;
  /**
   * Host plugin distribution spec §7.1: for a host whose adapter row installs a user-level plugin (Claude), whether it
   * is materialized in the IA home, and the command that adds it. This verb only names that command; it never runs it.
   */
  readonly userPlugin: UserPlugin | null;
  /**
   * The projection rendering this plan made, on the session an apply's mandate gate judged; null for a removal. The apply
   * writes exactly it, so the profile and the files written read one snapshot.
   */
  readonly rendered: HostOutput | null;
}
export interface UserPlugin {
  readonly installed: boolean;
  readonly command: string;
}
/** §7.1: the user-level command a workspace plan names when the plugin is missing. It takes no --root. */
export const USER_PLUGIN_COMMAND = 'ia host claude --user --apply';
export const USER_PLUGIN_MISSING = `The user-level plugin is not installed; run "${USER_PLUGIN_COMMAND}" to add it.`;

/** §4's machine-local sentence, per host. Every element — the projection included — is machine-local. */
export const MACHINE_LOCAL: Readonly<Record<HostName, string>> = {
  claude:
    'These files are machine-local: .mcp.json, .claude/settings.local.json, .claude/rules/ia-workspace.md, .claude/skills/ia-authoring/, the agents and skills generated from authored records under .claude/agents/ and .claude/skills/, and .ia/distributions/. Do not commit them; commit the bootstrap "ia host claude --commit" writes instead.',
  codex:
    'These files are machine-local: .codex/config.toml, AGENTS.md, .agents/skills/ia-authoring/, the skills generated from authored records under .agents/skills/, and .ia/distributions/. Do not commit them; commit the bootstrap "ia host codex --commit" writes instead.',
  gemini:
    'These files are machine-local: .gemini/settings.json, GEMINI.md, .gemini/skills/ia-authoring/, the agents and skills generated from authored records under .gemini/agents/ and .gemini/skills/, and .ia/distributions/. Do not commit them; commit the bootstrap "ia host gemini --commit" writes instead.',
  antigravity:
    'These files are machine-local: .agents/mcp_config.json, AGENTS.md, .agents/skills/ia-authoring/, the agents and skills generated from authored records under .agents/agents/ and .agents/skills/, and .ia/distributions/. Do not commit them; commit the bootstrap "ia host antigravity --commit" writes instead.',
};
/** The MCP element's one fixed addition, from the host's facts. */
export const MCP_APPROVAL = 'Claude Code asks for approval before starting a project MCP server.';
/**
 * From 2026-10-08 this says where the guard used to be registered, as from 2026-09-23 it said what the guard refused:
 * the guard is retired, so nothing it refused is refused now.
 */
export const GUARD_SCOPE =
  'ia host registers one guard group per authored @hook, which refuses an edit its paths and tools select unless the acting agent holds a governing @mandate granting Synthesis there; it registers no per-system steward guard, and applying the projection retires one an earlier release registered.';
/** §4's files, exported once so `ia doctor` names the same ones. */
export const MCP_PATH: Readonly<Record<HostName, string>> = {
  claude: '.mcp.json',
  codex: '.codex/config.toml',
  gemini: '.gemini/settings.json',
  antigravity: '.agents/mcp_config.json',
};
export const SETTINGS = '.claude/settings.local.json';
export const HOSTS_AREA = '.ia/distributions/hosts';
/**
 * The state files. Their presence says whether this workspace owns an element; their content is the mechanisms'.
 * `hooks` is a steward-guard registration an earlier release made, which the projection apply retires, and `receipt`
 * the receipt it writes beside the projection state.
 */
export const STATE = {
  mcp: (host: HostName): string => `${HOSTS_AREA}/${host}-${HOST_REGISTRATION}.json`,
  hooks: `${HOSTS_AREA}/claude-guard-${HOST_REGISTRATION}.json`,
  /** The ownership state of the groups registered for authored `@hook` records (distribution `hookStatePath`). */
  hookGroups: `${HOSTS_AREA}/claude-hooks-${HOST_REGISTRATION}.json`,
  projection: (host: HostName): string => `${HOSTS_AREA}/${host}-projection.json`,
  receipt: (host: HostName): string => `${HOSTS_AREA}/${host}-receipt.json`,
} as const;

/**
 * What one host's MCP element owns, named so a user can find and delete exactly it. Codex's is a marked block
 * (`reconcileConfig` in `@inventarch/distribution`), so the markers themselves are part of it: a leftover marker makes the
 * next plan refuse the block as unowned.
 */
const OWNED_MCP: Readonly<Record<HostName, string>> = {
  claude: 'the ia-workspace entry in .mcp.json',
  codex:
    `the IA block in .codex/config.toml, from "# BEGIN IA PROJECTION host-${HOST_REGISTRATION}" ` +
    `through "# END IA PROJECTION host-${HOST_REGISTRATION}", markers included`,
  gemini: 'the ia-workspace entry in .gemini/settings.json',
  antigravity: 'the ia-workspace entry in .agents/mcp_config.json',
};
const OWNED_GUARD = `the IA guard group in ${SETTINGS}`;
/** The groups registered for authored `@hook` records, each running the guard for its hook. */
const OWNED_HOOKS = `every IA hook group in ${SETTINGS} (each runs the guard for one authored @hook)`;
/**
 * The repair for an ownership state file that cannot be read, or null when `path` is not one. The mechanisms refuse
 * every plan until the file goes, and deleting it alone would leave what it owned looking unmanaged, so the repair
 * deletes both. `ia host` and `ia doctor` both print it, so the two cannot word it differently.
 */
export function stateRepair(host: HostName, path: string, rerun: string): string | null {
  if (path === STATE.mcp(host)) return `Delete ${path} and ${OWNED_MCP[host]}, then run "${rerun}".`;
  if (host === 'claude' && path === STATE.hooks) return `Delete ${path} and ${OWNED_GUARD}, then run "${rerun}".`;
  // The hook ownership state names the groups it owns, so both go before the rerun.
  if (host === 'claude' && path === STATE.hookGroups) return `Delete ${path} and ${OWNED_HOOKS}, then run "${rerun}".`;
  if (path === STATE.projection(host) || path === STATE.receipt(host)) return `Delete ${path}, then run "${rerun}".`;
  return null;
}
/**
 * The repair for an owned entry changed by hand. Apply refuses it and removal refuses it too, so it goes first; then
 * removal clears the ownership state and registration starts over. Each step was exercised against the verb.
 */
export function modifiedRepair(host: HostName, elements: readonly ('mcp' | 'hooks')[]): string {
  const owned = elements.map((element) => (element === 'mcp' ? OWNED_MCP[host] : OWNED_GUARD)).join(' and ');
  return `Delete ${owned}, then run "ia host ${host} --remove --apply" and register again.`;
}
/** §6: each pending journal names its own recovery on the distribution binary. `ia doctor` reports the same ones. */
export const JOURNALS: readonly (readonly [string, string])[] = [
  [`${HOSTS_AREA}/pending.json`, 'recover-host'],
  [`${HOSTS_AREA}/guard-pending.json`, 'recover-guard'],
  [`${HOSTS_AREA}/lifecycle-pending.json`, 'recover-lifecycle'],
];
/** §5: the lock every host sub-transaction holds while it writes (`acquireHostRegistrationLock`). */
export const HOST_LOCK = `${HOSTS_AREA}/lock.json`;
/**
 * The close of a remedy whose follow-up is the refused command itself, run again as typed, so the recovery before it is
 * the one command named. `ia init --host` cannot simply be run again once it has initialized, so it names `ia host`
 * instead of such a remedy.
 */
export const THEN_RERUN = ', then rerun.';
/** The recovery `command` (`recover`, `recover-host`, …) of `root`, as argv after `ia`. */
export const recoverArgv = (command: string, root: string): readonly string[] => [
  'recover',
  command === 'recover' ? 'installation' : command.replace(/^recover-/, ''),
  '--root',
  root,
];
/** An installed CLI recovery, delegating the named distribution mechanism with an explicit root. */
export const recoverCommand = (command: string, root: string): string =>
  `ia recover ${command === 'recover' ? 'installation' : command.replace(/^recover-/, '')} --root ${quote(root)}`;
/** Recovery needs an existing explicit root, including one whose initialization was interrupted. */
export function runRecovery(context: Context): Result {
  const mechanisms = {
    installation: recoverInstallation,
    host: recoverHost,
    guard: recoverGuardRegistration,
    lifecycle: recoverLifecycleRegistration,
  };
  const selected = context.args.positionals[0] ?? 'installation';
  if (!Object.hasOwn(mechanisms, selected))
    throw new UsageError('Recovery must be installation, host, guard or lifecycle');
  const root = requireRoot(context);
  try {
    const result = mechanisms[selected as keyof typeof mechanisms](root);
    return {
      exitCode: 0,
      stdout: context.json
        ? JSON.stringify({ version: 1, ok: true, recovery: selected, root, result }) + '\n'
        : `${selected} recovery: ${result.status}.\n`,
      stderr: '',
    };
  } catch (error) {
    const refusal = refusalOf(error);
    throw new Refusal(
      refusal.code,
      refusal.message,
      3,
      refusedPath(error) === null ? refusal.where : { path: refusedPath(error)! },
      `Preserve the recovery state, resolve the reported conflict or wait for its running owner to finish, then run "ia recover ${selected} --root ${quote(root)}".`,
    );
  }
}

/**
 * §5: a held host lock names its recovery. It is another run or a killed one, and nothing here can tell which, so the
 * next action names the recovery that decides it — `recoverHost` takes the lock in recovery mode, which clears a dead
 * holder's lock and refuses a live one. It names no `ia host` command, so `--root` needs no rewrite.
 */
export const lockNext = (root: string): string =>
  `Another ia host run holds the host lock, or a killed run left it: run "${recoverCommand('recover-host', root)}" (it clears a dead holder's lock and refuses a live one)${THEN_RERUN}`;
/**
 * The refusal for a held host lock, located at the lock and naming its recovery, or null for any other error. Every
 * mechanism an `ia host` apply or an install's projection refresh runs raises IA-DIST-INSTALL-BUSY only from that
 * lock, so there the code alone identifies it.
 */
export function lockRefusal(error: unknown, root: string): Refusal | null {
  const refusal = refusalOf(error);
  return refusal.code === 'IA-DIST-INSTALL-BUSY'
    ? new Refusal(refusal.code, refusal.message, 3, { path: HOST_LOCK }, lockNext(root))
    : null;
}
/** lifecycle-profile.ts: Codex's hooks are unavailable, and the profile says why. */
const CODEX_HOOKS = lifecycleProfile('codex', '0.116.0').reason ?? 'Codex hooks are unavailable.';

/** §3, through the service: a missing or malformed pin or archive is IA-DIST-ARTIFACT-UNAVAILABLE. */
const bundledPin = (packageRoot: string): ReturnType<typeof readHostPin> =>
  located(null, DAMAGED, () => readHostPin(packageRoot));
/** The running installation's payload release, or null with the code that kept it from being read. */
export type Pinned = { readonly release: string } | { readonly release: null; readonly code: string };
/**
 * §7: the release `ia doctor` and `ia inspect` observe hosts against. An installation that carries no payload is not
 * an error there: the release comparison is skipped, and doctor says why with the code.
 */
export function pinnedRelease(packageRoot: string): Pinned {
  try {
    return { release: readHostPin(packageRoot).pin.release };
  } catch (error) {
    return { release: null, code: codeOf(error, 'IA-DIST-ARTIFACT-UNAVAILABLE') };
  }
}

/**
 * §4: the target must be a workspace, that is, hold `.ia/src`; anything else names ia init. Admission is checked where
 * the workspace is read (the renderers and `requireAdmittedWorkspace`), so a workspace that does not admit names
 * ia validate. A release descriptor is not asked for: a workspace that admits and ships no package is set up fully.
 * `named` is the root as the init it names spells it: `ia host` names the resolved root, and `ia project` the root as
 * its invocation typed it.
 */
export function requireWorkspace(root: string, named: string = root): void {
  if (!hasWorkspaceSource(root))
    throw new Refusal(
      'IA-CLI-CONFLICT',
      'The target is not a workspace: .ia/src is absent',
      3,
      { path: root },
      // `ia init` refuses a folder that already carries a release descriptor, so that one restores its sources instead.
      shipsPackage(root)
        ? `Restore the authored sources under .ia/src from source control, then run "ia validate --root ${quote(named)}".`
        : `Run "ia init ${quote(named)}" first.`,
    );
}
/** The journal a failed transaction left behind, if any, with the command that recovers it. */
export const pendingJournal = (root: string): readonly [string, string] | undefined =>
  JOURNALS.find(([path]) => existsSync(resolve(root, path)));
/** The recovery is the one command named; the refused command is simply run again after it. */
export const recoverNext = (root: string, command: string): string =>
  `Run "${recoverCommand(command, root)}"${THEN_RERUN}`;
/**
 * A next action of this verb made runnable from any cwd: every quoted `ia host <host>` or `ia project <host>` command
 * it names, and the `ia validate` a workspace that does not admit names (host-projection.ts), gains `--root <root>`.
 * `ia init --host` uses it, because its `<directory>` may not be the cwd a rerun discovers from, and so do `ia project`
 * and `ia doctor`. Every such command opens with `"ia host <host>`, `"ia project <host>` or `"ia validate`, and one
 * that names `--root` itself is left as it is, so the rewrite reaches each one and nothing else.
 */
export const rootedNext = (next: string, host: HostName, root: string): string =>
  next.replace(
    new RegExp(`"ia (?:host ${host}|project ${host}|validate)(?![^"]*\\s--root\\b)`, 'g'),
    (command) => `${command} --root ${quote(root)}`,
  );
/** A next action as printed: with `--root` given, each `ia host <host>` command in it carries the root. */
export const hostNext = (text: string, host: HostName, root: string, rooted: boolean): string =>
  rooted ? rootedNext(text, host, root) : text;
/** The file a mechanism located its refusal at (`locate` in @inventarch/distribution's files.ts), or null. */
export const refusedPath = (error: unknown): string | null =>
  /^IA-/.test(codeOf(error, '')) &&
  error !== null &&
  typeof error === 'object' &&
  'path' in error &&
  typeof error.path === 'string'
    ? error.path
    : null;
/**
 * §6: the repair for a projection refusal with `code` located at `path`. The ownership state has its own repair; a
 * guard group the retirement refuses as changed is deleted by hand, after which the retirement removes the ownership
 * state alone, and settings it cannot read are fixed; any other file is never replaced or adopted, so it is moved or
 * deleted first. `ia host`, `ia doctor` and the install refresh all name it this way.
 */
export const projectionRepair = (host: HostName, path: string, rerun: string, code?: string): string =>
  code === 'IA-CLI-FAILED'
    ? `Make ${path} writable and release any file lock, then run "${rerun}".`
    : (stateRepair(host, path, rerun) ??
      (![SETTINGS, '.claude/settings.json'].includes(path)
        ? `Move or delete ${path}, then run "${rerun}".`
        : code === undefined || code === 'IA-DIST-LOCAL-MODIFICATION'
          ? `Delete only the IA guard group in ${path}, then run "${rerun}".`
          : `Fix ${path}, then run "${rerun}".`));
/**
 * What a hook-registration refusal carries so it can name its own recovery: an owned group deleted (`missing`), or
 * changed or duplicated (`modified`), by hand, or a recorded host payload a change of hooks needs and cannot use.
 */
export type HookRefusal =
  | { readonly drift: 'missing' | 'modified'; readonly hook: string }
  | { readonly drift: 'foreign'; readonly hook: string; readonly path: string }
  | { readonly payload: string };
/** The populated skill folder a projection refusal names (distribution's `skillFolder`), if any. */
export const skillFolderOf = (error: unknown): string | undefined =>
  error !== null && typeof error === 'object' && 'skillFolder' in error && typeof error.skillFolder === 'string'
    ? error.skillFolder
    : undefined;
/** The repair for a generated skill refused at a folder that holds the user's files: those files go, or the name changes. */
export const folderRepair = (folder: string, rerun: string): string =>
  `Move the files out of ${folder}, or rename the @capability that renders it, then run "${rerun}".`;
/** The hook refusal an error carries (`hookRefusal`), if any. */
export const hookRefusalOf = (error: unknown): HookRefusal | undefined =>
  error !== null && typeof error === 'object' && 'hookRefusal' in error
    ? (error.hookRefusal as HookRefusal)
    : undefined;
/**
 * The recovery for a hook refusal, as `ia doctor` names it: a group taken away by hand is one apply never puts back on
 * its own, so the removal drops the registration (after a changed or duplicated group, which the removal refuses too,
 * is deleted) and `ia host` registers the workspace's hooks again; a payload a change needs is materialized by `ia host`.
 */
export const hookRepair = (refusal: HookRefusal): string =>
  'payload' in refusal
    ? `Run "ia host claude --apply" to materialize this release's payload and register the workspace's hooks against it.`
    : refusal.drift === 'foreign'
      ? `Delete only the unowned IA hook group for ${refusal.hook} in ${refusal.path}, preserving other groups and settings, then run "ia host claude --remove --apply" to finish removal. Protection may remain active until that group is removed.`
      : refusal.drift === 'modified'
        ? `Delete every IA hook group for ${refusal.hook} in ${SETTINGS}, then run "ia host claude --remove --apply" and register again with ia host.`
        : `Run "ia host claude --remove --apply", which drops the registration of the hook group deleted by hand, then register again with ia host.`;
/** A journal owns recovery; raw operating-system errors never authorize deleting settings or ownership. */
export function projectionFailure(error: unknown, root: string, host: HostName, rerun: string): Refusal {
  const refusal = refusalOf(error),
    journal = pendingJournal(root);
  if (journal !== undefined)
    return new Refusal(refusal.code, refusal.message, 3, { path: journal[0] }, recoverNext(root, journal[1]));
  const busy = lockRefusal(error, root);
  if (busy !== null) return busy;
  const located = refusedPath(error);
  if (located !== null) {
    const path = isAbsolute(located) ? relative(root, located).replaceAll('\\', '/') : located;
    return new Refusal(
      refusal.code,
      refusal.message,
      3,
      { path },
      rootedNext(
        skillFolderOf(error) !== undefined
          ? folderRepair(skillFolderOf(error)!, rerun)
          : hookRefusalOf(error) === undefined
            ? projectionRepair(host, path, rerun, refusal.code)
            : hookRepair(hookRefusalOf(error)!),
        host,
        root,
      ),
    );
  }
  const system = error as NodeJS.ErrnoException | null;
  if (system && ['EACCES', 'EPERM', 'EBUSY', 'EROFS', 'EISDIR', 'ENOTDIR'].includes(system.code ?? '')) {
    const path =
      typeof system.path === 'string' ? (system.path.endsWith('.tmp') ? dirname(system.path) : system.path) : root;
    return new Refusal(
      refusal.code,
      refusal.message,
      3,
      { path },
      rootedNext(`Make ${path} writable and release any file lock, then run "${rerun}".`, host, root),
    );
  }
  return new Refusal(
    refusal.code,
    refusal.message,
    3,
    refusal.where,
    rootedNext(
      error instanceof Refusal && refusal.next !== null ? refusal.next : `Run "${rerun}" to finish.`,
      host,
      root,
    ),
  );
}
/**
 * Host registration spec §4: the hosts whose projection this workspace owns, by their projection state's presence, as
 * `ia host`, `ia doctor` and the install refresh decide it, a projection `ia project` wrote without a registration
 * included.
 */
export const projectedHosts = (root: string): readonly HostName[] =>
  WORKSPACE_HOSTS.filter((host) => existsSync(resolve(root, STATE.projection(host))));
/**
 * The apply that repairs `host`'s projection, which `ia doctor` and the install refresh both name:
 * `ia host <host> --apply` for a registered host, and `ia project <host> --apply` for a projection `ia project` wrote
 * without a registration, which `ia host` would also register an MCP server for.
 */
export const projectionRerunArgv = (root: string, host: HostName): readonly string[] =>
  existsSync(resolve(root, STATE.mcp(host))) ? ['host', host, '--apply'] : ['project', host, '--apply'];
export const projectionRerun = (root: string, host: HostName): string =>
  `ia ${projectionRerunArgv(root, host).join(' ')}`;
/** §6: a pending journal refuses the whole verb and names the recovery that clears it. `ia project` shares it. */
export function requireIdle(root: string, supplied: string): void {
  try {
    assertHostRegistrationIdle(root);
  } catch (error) {
    const refusal = refusalOf(error);
    const [journal, command] = pendingJournal(root) ?? JOURNALS[0]!;
    throw new Refusal(refusal.code, refusal.message, 3, { path: journal }, recoverNext(supplied, command));
  }
}

/** A mechanism's refusal as an element conflict: the service's code and message, located at its file. */
function conflictOf(error: unknown, path: string): Conflict {
  const refusal = refusalOf(error);
  const raw = error as NodeJS.ErrnoException | null;
  const at =
    refusedPath(error) ??
    (typeof raw?.path === 'string' ? (raw.path.endsWith('.tmp') ? dirname(raw.path) : raw.path) : path);
  const hook = hookRefusalOf(error),
    folder = skillFolderOf(error);
  return {
    code: refusal.code,
    path: at,
    reason: refusal.message,
    ...(hook === undefined ? {} : { hook }),
    ...(folder === undefined ? {} : { folder }),
  };
}
const pin = (text: string | null): string | null =>
  text === null ? null : createHash('sha256').update(text).digest('hex');
/** A registration plan's action, from the bytes it would write against the bytes it read. */
const actionOf = (plan: {
  readonly before: { readonly config: string | null; readonly state: string | null };
  readonly after: { readonly config: string | null; readonly state: string | null };
}): Element['action'] =>
  plan.after.state === null
    ? 'remove'
    : plan.before.state === null
      ? 'create'
      : pin(plan.after.config) === plan.before.config && pin(plan.after.state) === plan.before.state
        ? 'unchanged'
        : 'update';
/** One registration element, planned by its mechanism; `none` when a removal finds nothing owned. */
function registrationElement(path: string, owned: boolean, remove: boolean, plan: () => HostPlan): Element {
  if (remove && !owned) return { id: 'mcp', action: 'none', paths: [path], capability: 'absent', conflict: null };
  try {
    return { id: 'mcp', action: actionOf(plan()), paths: [path], capability: 'registered', conflict: null };
  } catch (error) {
    return { id: 'mcp', action: 'refused', paths: [path], capability: 'refused', conflict: conflictOf(error, path) };
  }
}
/**
 * §4: the context element. Claude reports it `not selected` until the gate lifts; Codex reports it `unsupported by
 * host`, because it is delivered through lifecycle hooks and Codex hooks are unavailable, so both hosts carry the
 * same three rows.
 */
const contextElement = (host: HostName): Element => ({
  id: 'context',
  action: 'none',
  paths: [],
  capability: host === 'claude' ? 'not selected' : 'unsupported by host',
  conflict: null,
});
/**
 * §4 `projection`, planned by the real planners: the retirement of an owned guard registration, then the file plan.
 * Both read only the workspace, so the plan is exactly apply's. A retirement is a change, and so is a missing receipt,
 * which every apply writes, so a projection whose files are unchanged is then an update; a removal that finds only a
 * guard registration or a receipt removes them. `ia project` plans with it, and both verbs' applies re-plan with it
 * (`replanProjection`), so no two of them can plan the projection differently.
 */
export function projectionElement(
  root: string,
  host: HostName,
  rendered: HostOutput | null,
  cache: HookCache = null,
  verify?: HostVerifier,
): Element {
  const refused = (conflict: Conflict): Element => ({
    id: 'projection',
    action: 'refused',
    paths: [],
    capability: 'refused',
    conflict,
  });
  let guard: 'retire' | 'none', hooks: readonly HookAction[], unregistered: readonly UnsupportedRow[];
  try {
    guard = planRetirement(root, host) === null ? 'none' : 'retire';
    const step = planHookStep(root, host, rendered, cache, verify);
    hooks = step.plan?.hooks ?? [];
    unregistered = step.unregistered;
  } catch (error) {
    return refused(conflictOf(error, SETTINGS));
  }
  try {
    const files = planFiles(root, host, rendered).actions;
    const touched = files.filter((file) => file.action !== 'foreign'),
      changes = guard === 'retire' || hooks.some((hook) => hook.action !== 'unchanged'),
      receipt = existsSync(resolve(root, STATE.receipt(host)));
    const action: Element['action'] =
      rendered === null
        ? touched.some((file) => file.action === 'remove') || changes || receipt
          ? 'remove'
          : 'none'
        : touched.every((file) => file.action === 'unchanged') && !changes && receipt
          ? 'unchanged'
          : touched.every((file) => file.action === 'create') && !changes
            ? 'create'
            : 'update';
    return {
      id: 'projection',
      action,
      paths: touched.map((file) => file.path),
      capability: action === 'none' ? 'absent' : 'registered',
      conflict: null,
      files,
      guard,
      ...(host === 'claude' ? { hooks } : {}),
      unsupported: notTaken(rendered?.receipt.unsupported ?? [], unregistered),
    };
  } catch (error) {
    return refused(conflictOf(error, STATE.projection(host)));
  }
}

/** The invocation is rebuilt from the parsed arguments, so the printed command is the one that was understood. */
function invocationOf(context: Context, host: HostName, remove: boolean): string {
  const root = context.args.value('root');
  return [
    `ia host ${host}`,
    ...(remove ? ['--remove'] : []),
    ...(root === undefined ? [] : ['--root', quote(root)]),
  ].join(' ');
}

/** §4's plan. It reads the workspace and the package's pin and writes nothing, the payload included. */
export function collectHost(context: Context): HostView {
  const { args, host } = context;
  // Host plugin distribution spec §4: the adapter table decides. An unknown host is usage, and so is --context with
  // Codex; both precede every read (contract §1.2). A known row without the workspace set (Cursor, planned) refuses.
  const given = args.positionals[0] ?? '';
  if (hostRow(given) === undefined)
    throw new UsageError(`ia host takes claude, codex, copilot or cursor; got ${given}`);
  const row = workspaceRow(given);
  if (row === undefined) {
    // Raised before the root is resolved, so the command names the root as it was typed.
    const typed = args.value('root');
    if (bootstrapRow(given) !== undefined)
      throw new Refusal(
        'IA-DIST-HOST-UNSUPPORTED',
        `${hostRow(given)!.label} takes only the committed bootstrap; nothing was written`,
        3,
        null,
        `Run "ia host ${given} --commit${typed === undefined ? '' : ` --root ${quote(typed)}`}" to plan it.`,
      );
    throw new Refusal(
      'IA-DIST-HOST-UNSUPPORTED',
      `${hostRow(given)!.label} support is planned; nothing was written`,
      3,
      null,
      `Run "ia host claude${typed === undefined ? '' : ` --root ${quote(typed)}`}" to plan a supported host; Codex is supported too.`,
    );
  }
  const name: HostName = row.id;
  const remove = args.flag('remove'),
    selected = args.value('context');
  if (selected !== undefined && name !== 'claude')
    throw new UsageError(
      name === 'codex'
        ? '--context applies to claude only; Codex hooks are unavailable'
        : '--context applies to claude only',
    );
  const supplied = requireRoot(context);
  requireWorkspace(supplied);
  // Host registration spec §4's gate: until the binding's coordinate, bootstrap and policy are derived and one context
  // run from a v2 payload is observed generating, the context element refuses. The spec fixes this code for the gate.
  if (selected !== undefined)
    throw new Refusal(
      'IA-DIST-HOST-UNSUPPORTED',
      'The lifecycle context element is not qualified in this release',
      3,
      { path: supplied },
      `Run "ia host ${name}" to plan the registration without the context element.`,
    );
  // The mechanisms record the real path (files.ts `workspace()`), so the plan works on the same one.
  const root = realpathSync(supplied);
  // Every IA home remedy ends by planning this invocation again; `runHost` adds `--root` as it does to every next action.
  const plan = `ia host ${name}${remove ? ' --remove' : ''}`;
  const home = hostHome(host.env, plan);
  // §5: neither may contain the other; the service raises IA-DIST-PATH-UNSAFE.
  located(supplied, `Move the workspace, or set IA_HOME to an absolute directory outside it; then run "${plan}".`, () =>
    assertHomeOutsideWorkspace(home, root),
  );
  // §5: refuse a home that itself looks like a workspace at plan time, before any payload write is attempted.
  located(null, homeSrcRemedy(home, plan), () => assertIaHomeUsable(home));
  const { pin: bundled } = bundledPin(host.packageRoot);
  requireIdle(root, supplied);
  // §4: zero error findings before anything is rendered or registered. A removal renders nothing and reads no record,
  // so it needs neither an admitting workspace nor records that open: it is what restores editing when a broken record
  // or an unreadable workspace leaves a hook group refusing the repair.
  // A workspace apply writes the projection `ia project --apply` writes, so it is the effect mode (Execution) under the
  // participant's mandate profile, judged on the rendering session before the confirmation; its plan writes nothing,
  // `--remove` restores editing, and `--user` reads no workspace, so none of them is gated.
  const rendered: HostOutput | null = remove
    ? null
    : renderProjectionFor(root, name, args.flag('apply') ? sessionGate(context, 'effect') : undefined);
  // A host home reached through a symbolic link or junction is refused by the mechanism (IA-DIST-PATH-UNSAFE), because
  // the payload it verifies must be the one the registration names; the remedy is a home with no link in its path.
  const expected: HostCacheTarget = located(
    null,
    `Set IA_HOME to a directory path with no links, or unset it; then run "${plan}".`,
    () => expectedHostCache(hostPayloadPath(home, bundled.release), bundled.release),
  );
  const owned = new Set<ElementId>();
  if (existsSync(resolve(root, STATE.mcp(name)))) owned.add('mcp');
  const mcp = registrationElement(MCP_PATH[name], owned.has('mcp'), remove, () =>
    remove ? planHostFor(root, name, null, HOST_REGISTRATION) : planHostFor(root, name, expected),
  );
  return {
    root: supplied,
    host: name,
    remove,
    release: bundled.release,
    home,
    elements: [mcp, contextElement(name), projectionElement(root, name, rendered, remove ? null : { expected })],
    undo: `ia host ${name} --remove --apply`,
    invocation: invocationOf(context, name, remove),
    owned,
    rooted: context.args.value('root') !== undefined,
    userPlugin:
      row.id === 'claude' && row.user === 'plugin'
        ? {
            installed: readMaterializedPlugin(home) !== null || marketplaceRecorded(home),
            command: USER_PLUGIN_COMMAND,
          }
        : null,
    rendered,
  };
}

/** One applied element; the projection's also says whether it retired a steward-guard registration first. */
export interface AppliedElement {
  readonly id: ElementId;
  readonly status: string;
  readonly guard?: 'retired' | 'none';
}
export interface HostApplied {
  readonly status: 'host-registered' | 'host-removed';
  readonly elements: readonly AppliedElement[];
  readonly observed: false;
}
/** What an apply that retired the steward guard says it did. */
export const GUARD_RETIRED =
  'Retired the steward guard an earlier release registered: its group in .claude/settings.local.json and its ownership state are removed.';
/** A next action of this verb as printed: with `--root` given, each `ia host` command in it carries the root. */
const say = (view: Pick<HostView, 'host' | 'root' | 'rooted'>, text: string): string =>
  hostNext(text, view.host, view.root, view.rooted);
/** The next action a conflict renders, and the one its refusal carries, rooted when `--root` was given. */
const nextFor = (view: HostView, id: ElementId, conflict: Conflict): string =>
  safeRootAdvice(say(view, conflictNext(view, id, conflict)), [view.root]);
/** The unrooted next action for a conflict. */
function conflictNext(view: HostView, id: ElementId, conflict: Conflict): string {
  const rerun = `ia host ${view.host}${view.remove ? ' --remove' : ''} --apply`;
  // An unreadable ownership state: the mechanisms locate the refusal at the state file itself.
  const unreadable = stateRepair(view.host, conflict.path, rerun);
  if (unreadable !== null) return unreadable;
  if (conflict.code === 'IA-DIST-LOCAL-MODIFICATION' && id === 'mcp') {
    // Owned: removal tolerates a deleted entry, so deleting it and re-registering converges. Unowned: remove that
    // entry, made exact for Codex, where the collision can be any ia-workspace table or a file that no longer parses.
    if (view.owned.has('mcp')) return modifiedRepair(view.host, ['mcp']);
    return view.host === 'codex'
      ? 'Remove any ia-workspace server outside the IA block from .codex/config.toml and make sure the file parses as TOML, then run "ia host codex --apply".'
      : `Remove that entry, then run "ia host ${view.host} --apply".`;
  }
  if (id === 'projection')
    return conflict.folder !== undefined
      ? folderRepair(conflict.folder, rerun)
      : conflict.hook === undefined
        ? projectionRepair(view.host, conflict.path, rerun, conflict.code)
        : hookRepair(conflict.hook);
  return `Fix ${conflict.path}, then run "${rerun}".`;
}
const refusalFor = (view: HostView, id: ElementId, conflict: Conflict): Refusal =>
  new Refusal(conflict.code, conflict.reason, 3, { path: conflict.path }, nextFor(view, id, conflict));
/** Apply's re-plan against the verified payload. A refusal found here is raised before any workspace write. */
function replan<T>(view: HostView, id: ElementId, path: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw refusalFor(view, id, conflictOf(error, path));
  }
}
/**
 * Apply's re-plan of the projection, shared by `ia host --apply` and `ia project --apply`: the projection element
 * planned against the rendering the apply writes, so a conflict either of its planners finds (the guard retirement or
 * the file plan) is raised, worded by the verb's `refuse`, before anything is written. `applyHostProjection` plans
 * both again before its first write.
 */
export function replanProjection(
  root: string,
  host: HostName,
  rendered: HostOutput | null,
  refuse: (conflict: Conflict) => Refusal,
  cache: HookCache = null,
  verify?: HostVerifier,
): void {
  const { conflict } = projectionElement(root, host, rendered, cache, verify);
  if (conflict !== null) throw refuse(conflict);
}
/**
 * §3. A payload directory that fails verification is named by the mechanism and the remedy is to delete
 * it; nothing overwrites it. Any other failure is the bundled payload's own, which only a reinstall repairs.
 */
function materialize(view: HostView, packageRoot: string, verify: HostVerifier): string {
  const { pin: bundled, archive, archivePath } = bundledPin(packageRoot);
  const payload = hostPayloadPath(view.home, bundled.release);
  // Re-checked explicitly rather than inferred from a caught refusal's message: verifyNaming's own PATH-UNSAFE
  // wrapping ("... at <payload>; delete that directory") also names a path under view.home, so pattern-matching the
  // message would misroute a real corrupt-payload refusal into this remedy.
  located(null, say(view, homeSrcRemedy(view.home, `ia host ${view.host} --apply`)), () =>
    assertIaHomeUsable(view.home),
  );
  try {
    return materializeHostPayload({ home: view.home, archive: archive(), pin: bundled, verify }).directory;
  } catch (error) {
    const refusal = refusalOf(error),
      corrupt = refusal.message.includes(payload);
    throw new Refusal(
      refusal.code,
      refusal.message,
      3,
      { path: corrupt ? payload : archivePath },
      corrupt ? say(view, `Delete ${payload}, then run "ia host ${view.host} --apply".`) : DAMAGED,
    );
  }
}

/**
 * §4: mcp, projection in order; removal in reverse. The payload is materialized, then every sub-transaction is
 * re-planned with the verifying planners before any is applied — the projection's guard retirement and file plan
 * included — so a refusal any planner can find is raised before the workspace changes; each apply then re-plans under
 * the host lock and refuses a plan that went stale. The projection is applied through `applyHostProjection`, the one
 * writer of projection files, which retires an owned steward guard before any projection file changes and reports it as
 * the element's `guard`. Cancellation is observed between sub-transactions. A failure after an element was written
 * names the rerun that finishes the set, or the recovery a pending journal needs. `checkpoint` runs after each element
 * completes, which is where an interruption test cuts.
 */
export function applyHostSet(
  view: HostView,
  packageRoot: string,
  signal?: AbortSignal,
  checkpoint: (id: ElementId) => void = () => {},
): HostApplied {
  const refused = view.elements.find((element) => element.conflict !== null);
  if (refused !== undefined) throw refusalFor(view, refused.id, refused.conflict!);
  const root = realpathSync(view.root),
    host = view.host;
  const rerun = `ia host ${host}${view.remove ? ' --remove' : ''} --apply`;
  const done: AppliedElement[] = [];
  const skipped = (id: ElementId): AppliedElement => ({
    id,
    status: view.elements.find((element) => element.id === id)!.capability,
  });
  /** A failure as the refusal it raises: a pending journal's recovery, the held lock's, or once anything was written, the rerun. */
  const failure = (error: unknown): unknown => {
    const refusal = refusalOf(error),
      journal = pendingJournal(root);
    if (journal !== undefined)
      return new Refusal(
        refusal.code,
        refusal.message,
        3,
        { path: journal[0] },
        say(view, recoverNext(view.root, journal[1])),
      );
    const busy = lockRefusal(error, view.root);
    if (busy !== null) return busy;
    if (done.length > 0)
      return new Refusal(refusal.code, refusal.message, 3, refusal.where, say(view, `Run "${rerun}" to finish.`));
    return error;
  };
  const step = (id: ElementId, run: () => Omit<AppliedElement, 'id'>): void => {
    if (signal?.aborted) throw new Interrupted(say(view, `Run "${rerun}" to finish.`));
    let applied: Omit<AppliedElement, 'id'>;
    try {
      applied = run();
    } catch (error) {
      if (id === 'projection') throw projectionFailure(error, root, host, rerun);
      throw failure(error);
    }
    done.push({ id, ...applied });
    checkpoint(id);
  };
  /**
   * The host's join receipts. Receipts that cannot be read are never replaced, and a rerun alone would refuse again, so
   * their refusal names deleting them first: they are derived, and the rerun records them again. Any other failure is
   * `failure`'s.
   */
  const joinFailure = (error: unknown): unknown => {
    if (refusedPath(error) !== JOINS || pendingJournal(root) !== undefined) return failure(error);
    const refusal = refusalOf(error);
    return new Refusal(
      refusal.code,
      refusal.message,
      3,
      { path: JOINS },
      say(view, `Delete ${JOINS}, then run "${rerun}".`),
    );
  };
  /**
   * The join recorded from the committed registration (`joinHost`), or dropped after a removal (`leaveHost`), once every
   * element is applied, so an interrupted apply leaves no join, or the previous one, which `ia doctor` reports as
   * unavailable or drifted rather than as current. A failure here names the rerun that finishes the set.
   */
  const receipt = (run: () => unknown): void => {
    try {
      run();
    } catch (error) {
      throw joinFailure(error);
    }
  };
  // Receipts that cannot be read refuse before anything is written, the payload included, rather than after the MCP
  // registration (`joinHost` and `leaveHost` read them again under the host lock).
  try {
    readJoins(root);
  } catch (error) {
    throw joinFailure(error);
  }
  /**
   * One verification of the payload for this command's plans before its first workspace write. It is made after the
   * last write to the payload (`materialize`), and only the MCP plan and the projection re-plan read through it. The
   * projection step plans its hooks afresh, so a payload that changed during the MCP apply refuses before the
   * projection's evidence or guard retirement is written; and every check that guards a commit (`applyHost` and
   * `applyHookRegistration` re-planning under the host lock, and their checks before activation and commit) verifies
   * afresh.
   */
  const verify = hostVerifier();
  const project = (rendered: HostOutput | null, cache: HookCache) => (): Omit<AppliedElement, 'id'> => {
    const { status, guard } = applyHostProjection(root, host, rendered, undefined, undefined, cache);
    return { status, guard };
  };
  if (!view.remove) {
    const cache = materialize(view, packageRoot, verify);
    const mcp = replan(view, 'mcp', MCP_PATH[host], () => planHost(root, host, cache, undefined, verify));
    // The rendering the plan's gated session made, re-planned against the files as they are now.
    const { rendered } = view;
    // Only a removal's view carries no rendering (collectHost); an apply always has the one its gated plan made.
    if (rendered === null) throw new Error('A host apply view carries no rendering');
    // The hook groups run the guard in the payload just materialized and verified.
    replanProjection(
      root,
      host,
      rendered,
      (conflict) => refusalFor(view, 'projection', conflict),
      { verified: cache },
      verify,
    );
    step('mcp', () => ({ status: applyHost(mcp).status }));
    done.push(skipped('context'));
    step('projection', project(rendered, { verified: cache }));
    receipt(() => joinHost(root, host, rendered.receipt.revision));
    return { status: 'host-registered', elements: done, observed: false };
  }
  // A removal plans only what the view found owned; `none` means there is nothing of that element to remove.
  const absent = (id: ElementId): boolean => view.elements.find((element) => element.id === id)!.action === 'none';
  replanProjection(root, host, null, (conflict) => refusalFor(view, 'projection', conflict));
  const mcp = absent('mcp')
    ? null
    : replan(view, 'mcp', MCP_PATH[host], () => planHost(root, host, null, HOST_REGISTRATION));
  step('projection', project(null, null));
  done.push(skipped('context'));
  step('mcp', () => ({ status: mcp === null ? 'absent' : applyHost(mcp).status }));
  receipt(() => leaveHost(root, host));
  return { status: 'host-removed', elements: done, observed: false };
}

/**
 * A conflict as the `--json` envelopes print it: its code, path and reason. The descriptors a refusal carries to word
 * its own repair (`hook`, `folder`) stay internal; the repair is the refusal's `next`.
 */
export const printedConflict = (conflict: Conflict | null): Conflict | null =>
  conflict === null ? null : { code: conflict.code, path: conflict.path, reason: conflict.reason };
/** `--json`: the plan always, and `applied` only after an apply. */
const hostEnvelope = (view: HostView, applied: HostApplied | null): unknown => ({
  version: 1,
  command: 'host',
  root: view.root,
  host: view.host,
  apply: applied !== null,
  plan: {
    release: view.release,
    home: view.home,
    elements: view.elements.map((element) => ({ ...element, conflict: printedConflict(element.conflict) })),
    undo: view.undo,
    ...(view.userPlugin === null ? {} : { userPlugin: view.userPlugin }),
  },
  ...(applied === null ? {} : { applied }),
});

const FILE_SYMBOL: Readonly<Record<ProjectionAction['action'], SymbolName>> = {
  create: 'added',
  update: 'updated',
  unchanged: 'info',
  remove: 'removed',
  foreign: 'info',
};
const elementSymbol = (element: Element): SymbolName =>
  element.conflict !== null
    ? 'error'
    : element.action === 'none' || element.action === 'unchanged'
      ? 'info'
      : 'success';
function elementFields(view: HostView): readonly Field[] {
  return view.elements.map((element) => {
    const facts = [element.action, element.capability, ...(element.id === 'projection' ? [] : element.paths)];
    if (element.id === 'context' && element.capability === 'unsupported by host')
      facts.push(CODEX_HOOKS.replace(/\.$/, ''));
    if (element.guard === 'retire') facts.push(GUARD_RETIRE);
    if (element.conflict !== null) facts.push(`${element.conflict.code} ${element.conflict.reason}`);
    return {
      symbol: elementSymbol(element),
      label: element.id,
      value: words(facts.join('; ')),
      action: element.conflict === null ? null : words(nextFor(view, element.id, element.conflict)),
    };
  });
}
/** A projection plan's guard retirement as its plan says it, in `ia host` and `ia project` alike. */
export const GUARD_RETIRE = `first retires the steward guard registered in ${SETTINGS}`;
/**
 * Each projected file with its action, at `column`; a foreign steward file says why it is left alone. `ia host` nests
 * the rows under its projection element and `ia project` lists them as its file plan, so both word them alike.
 */
export const projectionFileRows = (
  files: readonly ProjectionAction[],
  column: number,
  caps: Capabilities,
): readonly string[] =>
  files.flatMap((file) =>
    entry(
      [
        [
          atom(file.path, 'cyan', 0),
          ...words(
            file.action === 'foreign'
              ? "foreign; not this workspace's projection to write or delete, left in place"
              : file.action,
            null,
            2,
          ),
        ],
      ],
      { column, symbol: FILE_SYMBOL[file.action] },
      caps,
    ),
  );
const HOOK_SYMBOL: Readonly<Record<HookAction['action'], SymbolName>> = {
  create: 'added',
  update: 'updated',
  unchanged: 'info',
  remove: 'removed',
};
/** Each authored `@hook`'s group with its action, worded alike by `ia host` and `ia project`. */
export const projectionHookRows = (
  hooks: readonly HookAction[],
  column: number,
  caps: Capabilities,
): readonly string[] =>
  hooks.flatMap((hook) =>
    entry(
      [[atom(hook.hook, 'cyan', 0), ...words(`hook group ${hook.action}`, null, 2)]],
      { column, symbol: HOOK_SYMBOL[hook.action] },
      caps,
    ),
  );
/** Each authored record the host does not take, with the reason, worded alike by `ia host` and `ia project`. */
export const unsupportedRows = (
  rows: readonly UnsupportedRow[],
  column: number,
  caps: Capabilities,
): readonly string[] =>
  rows.flatMap((row) =>
    entry(
      [[atom(row.identity, 'cyan', 0), ...words(`${row.word} not taken: ${row.reason}`, null, 2)]],
      { column, symbol: 'warning' },
      caps,
    ),
  );
/**
 * Each projected file, then each hook group and each record not taken, nested at the elements block's content column,
 * under the element they belong to.
 */
const fileBlock = (view: HostView, caps: Capabilities): readonly string[] => {
  const projection = view.elements.find((element) => element.id === 'projection'),
    column = indentOf(1) + blockSymbolWidth(view.elements.map(elementSymbol), caps.ascii) + 2;
  return [
    ...projectionFileRows(projection?.files ?? [], column, caps),
    ...projectionHookRows(projection?.hooks ?? [], column, caps),
    ...unsupportedRows(projection?.unsupported ?? [], column, caps),
  ];
};
const headerBlock = (view: HostView, caps: Capabilities): readonly string[] => [
  ...headerLine(
    'Plan',
    `host ${view.host}${view.remove ? ' --remove' : ''}`,
    [{ text: `release ${truncateDigest(view.release, caps.ascii)}`, column: 35 }],
    caps,
  ),
  ...headerLine('Root', view.root, [], caps),
  ...headerLine('Home', view.home, [], caps),
];
const elementsBlock = (view: HostView, caps: Capabilities): readonly string[] => [
  sectionLabel('Elements', caps),
  ...fieldRows(elementFields(view), { depth: 1 }, caps),
  ...fileBlock(view, caps),
];
/**
 * §4's machine-local sentence and, for a Claude registration, the MCP approval note and the guard's retirement (only
 * Claude ever registered the guard). `ia init --host` prints the same blocks after its host step, so the two verbs
 * cannot word them differently.
 */
export const hostNotes = (host: HostName, caps: Capabilities, remove = false): readonly (readonly string[])[] => [
  entry([words(MACHINE_LOCAL[host])], { depth: 1, symbol: 'warning' }, caps),
  ...(host === 'claude' && !remove
    ? [
        entry([words(MCP_APPROVAL)], { depth: 1, symbol: 'info' }, caps),
        entry([words(GUARD_SCOPE)], { depth: 1, symbol: 'info' }, caps),
      ]
    : []),
];
/**
 * Host plugin distribution spec §7.1: a registration plan also names the missing user-level plugin's command. It is
 * printed as is, never through `say`: that command belongs to no workspace, so it never carries --root.
 */
const notesBlocks = (view: HostView, caps: Capabilities): readonly (readonly string[])[] => [
  ...hostNotes(view.host, caps, view.remove),
  ...(view.userPlugin !== null && !view.userPlugin.installed && !view.remove
    ? [entry([words(USER_PLUGIN_MISSING)], { depth: 1, symbol: 'info' }, caps)]
    : []),
];

export function renderHostPlan(
  view: HostView,
  applied: HostApplied | null,
  caps: Capabilities,
  supplied?: string,
): string {
  const conflicted = view.elements.some((element) => element.conflict !== null);
  return document(
    [
      headerBlock(view, caps),
      applied === null
        ? entry([words('This is a preview. Nothing has been written.')], { depth: 1 }, caps)
        : entry(
            [
              words(
                applied.status === 'host-registered'
                  ? 'Registered: written; not observed answering.'
                  : 'Removed the owned host set.',
              ),
              ...(applied.elements.some((element) => element.guard === 'retired') ? [words(GUARD_RETIRED)] : []),
            ],
            { depth: 1, symbol: 'success' },
            caps,
          ),
      elementsBlock(view, caps),
      ...notesBlocks(view, caps),
      entry(
        [
          ...(applied === null && !conflicted
            ? commandFacts('Apply with "', `${view.invocation} --apply --yes`, '".', 3, caps, [view.root, supplied])
            : []),
          // `plan.undo` stays unrooted in `--json`; the printed command carries --root when it was given.
          ...(view.remove
            ? []
            : commandFacts('Undo with "', say(view, `"${view.undo}"`).slice(1, -1), '".', 3, caps, [view.root])),
          ...(applied !== null && !view.remove ? [words('Run "ia doctor" for the observed host state.')] : []),
        ],
        { depth: 0, symbol: 'step' },
        caps,
      ),
    ],
    { leadingBlank: true },
  );
}
/** Contract §2.0's summary: what the preview shows, without its note or footer, because the question is the action. */
const renderHostSummary = (view: HostView, caps: Capabilities): string =>
  document([headerBlock(view, caps), elementsBlock(view, caps), ...notesBlocks(view, caps)], { leadingBlank: true });
export const CONFIRMATION = 'Apply this host registration? [y/N] ';
const REMOVAL_CONFIRMATION = 'Remove this host registration? [y/N] ';

const HOST_ACTION_FLAGS = ['user', 'local', 'commit', 'remove', 'context', 'apply', 'actor'] as const;

function firstHostActionFlag(args: Context['args']): string | null {
  for (const name of HOST_ACTION_FLAGS) {
    if (name === 'context' || name === 'actor') {
      if (args.value(name) !== undefined) return `--${name}`;
    } else if (args.flag(name)) {
      return `--${name}`;
    }
  }
  return null;
}

function optionalHostRoot(context: Context): string | null {
  if (context.args.value('root') !== undefined) return requireRoot(context);
  const found = discoverRoot(context.host.cwd, iaHomeOf(context.host.env));
  return found === undefined ? null : realpathSync(found);
}

function cancelledResult(caps: Capabilities): Result {
  return {
    exitCode: 0,
    stdout: document([entry([words('Cancelled. Nothing was changed.')], { depth: 0, symbol: 'info' }, caps)], {
      leadingBlank: true,
    }),
    stderr: '',
  };
}

export type HostPromptSelect = <T>(options: SelectPromptOptions<T>) => Promise<T | null>;

export interface RunHostOptions {
  readonly select?: HostPromptSelect | undefined;
}

/**
 * Interactive host & action picker for bare `ia host` on an eligible TTY. Presents all hosts from the matrix, scopes
 * follow-up actions strictly to the chosen host's capabilities, and dispatches through the standard preview + fresh
 * `y`/`yes` confirmation path (never auto-applying without consent).
 */
export async function runInteractiveHost(context: Context, select: HostPromptSelect = selectPrompt): Promise<Result> {
  const { args, caps, host } = context;
  const root = optionalHostRoot(context);
  const matrix = collectHostMatrix({
    root,
    env: host.env,
    version: host.version,
    packageRoot: host.packageRoot,
  });
  const sep = caps.ascii ? ' | ' : ' · ';
  const dash = caps.ascii ? ' - ' : ' — ';
  const hostChoice = await select<HostMatrixRow>({
    title: 'Select a host',
    subtitle:
      matrix.root === null
        ? `No workspace open${dash}only user-scoped host actions are available`
        : `Workspace: ${matrix.root}`,
    items: matrix.hosts.map((row) => ({
      value: row,
      label: row.label,
      hint: [
        `bootstrap: ${row.bootstrap.state}`,
        `local: ${row.local.state}`,
        ...(row.plugin.supported || row.plugin.bundleAvailable ? [`plugin: ${row.plugin.state}`] : []),
      ].join(sep),
      ...(row.status === 'planned'
        ? { badge: 'planned', disabled: 'planned' }
        : row.actions.length === 0
          ? { disabled: 'no actions available outside a workspace' }
          : row.actions.some((action) => action.recommended)
            ? { badge: 'recommended' }
            : {}),
    })),
    caps,
    env: host.env,
    write: host.interaction.write,
    signal: host.signal,
  });
  if (hostChoice === null) {
    host.signal?.throwIfAborted();
    return cancelledResult(caps);
  }

  const actionChoice = await select<HostAction>({
    title: `${hostChoice.label}${dash}select an action`,
    ...(hostChoice.plugin.guidance !== null ? { subtitle: hostChoice.plugin.guidance } : {}),
    items: hostChoice.actions.map((action) => ({
      value: action,
      label: action.title,
      hint: displayFix(action.fix),
      ...(action.recommended ? { badge: 'recommended' } : {}),
    })),
    caps,
    env: host.env,
    write: host.interaction.write,
    signal: host.signal,
  });
  if (actionChoice === null) {
    host.signal?.throwIfAborted();
    return cancelledResult(caps);
  }

  const [verb, ...baseRest] = actionChoice.fix.argv;
  const childRest: string[] = [...baseRest];
  if (!childRest.includes('--apply')) childRest.push('--apply');
  const suppliedRoot = args.value('root');
  if (actionChoice.fix.writesTo === 'repo' && suppliedRoot !== undefined && !childRest.includes('--root')) {
    childRest.push('--root', suppliedRoot);
  }
  if (args.flag('color')) childRest.push('--color');
  if (args.flag('no-color')) childRest.push('--no-color');
  if (args.flag('ascii')) childRest.push('--ascii');
  if (args.flag('quiet')) childRest.push('--quiet');

  if (verb === 'project') {
    const projectCommand = findCommand('project')!;
    const projectArgs = parseArguments(childRest, projectCommand.grammar);
    const { runProject } = await import('./project.js');
    return runProject({ ...context, command: projectCommand, args: projectArgs, json: false });
  }

  const hostArgs = parseArguments(childRest, context.command.grammar);
  const childContext: Context = { ...context, args: hostArgs, json: false };
  if (hostArgs.flag('user')) return runUserHost(childContext);
  if (hostArgs.flag('commit')) return runCommitHost(childContext);
  return runHost(childContext);
}

export async function runHost(context: Context, options?: RunHostOptions): Promise<Result> {
  const { args, caps, host, json } = context;
  const target = args.positionals[0];
  if (target === 'status') {
    const disallowed = firstHostActionFlag(args);
    if (disallowed !== null) throw new UsageError(`ia host status is read-only; ${disallowed} is not accepted`);
    const root = optionalHostRoot(context);
    const matrix = collectHostMatrix({
      root,
      env: host.env,
      version: host.version,
      packageRoot: host.packageRoot,
    });
    return {
      exitCode: 0,
      stdout: json ? JSON.stringify(hostStatusEnvelope(matrix)) + '\n' : renderHostMatrix(matrix, caps),
      stderr: '',
    };
  }
  if (target === undefined) {
    const disallowed = firstHostActionFlag(args);
    if (disallowed !== null)
      throw new UsageError(
        `Specify a host before ${disallowed}; ia host takes status, claude, codex, gemini, antigravity, copilot or cursor`,
      );
    if (
      !canPromptInteractively({
        stdinTTY: host.interaction.interactive,
        stdoutTTY: host.stdout.isTTY,
        env: host.env,
        json,
      })
    )
      throw new UsageError('ia host takes status, claude, codex, gemini, antigravity, copilot or cursor');
    return runInteractiveHost(context, options?.select ?? selectPrompt);
  }
  // Host plugin distribution spec §6.3: `--user` is the user-level entry point, which needs no workspace.
  if (args.flag('local') && !args.flag('user')) throw new UsageError('--local applies with --user only');
  if (args.flag('user')) return runUserHost(context);
  if (args.flag('commit')) return runCommitHost(context);
  let view: HostView;
  try {
    view = collectHost(context);
  } catch (error) {
    // Refusals raised before a view exists — the --context gate, a pending journal — name `ia host` commands too. A
    // root that is not a directory is requireRoot's own refusal, whose next action already spells the whole invocation.
    const supplied = args.value('root'),
      name = args.positionals[0],
      row = name === undefined ? undefined : workspaceRow(name);
    const given = supplied === undefined ? undefined : resolve(host.cwd, supplied);
    if (
      !(error instanceof Refusal) ||
      error.next === null ||
      given === undefined ||
      !statSync(given, { throwIfNoEntry: false })?.isDirectory() ||
      row === undefined
    )
      throw error;
    // The real path requireRoot resolved, which succeeded before any of these refusals could be raised.
    throw new Refusal(
      error.code,
      error.message,
      error.exit,
      error.where,
      rootedNext(error.next, row.id, realpathSync(given)),
      error.at,
    );
  }
  const rendered = (applied: HostApplied | null): Result =>
    json
      ? { exitCode: 0, stdout: JSON.stringify(hostEnvelope(view, applied)) + '\n', stderr: '' }
      : { exitCode: 0, stdout: renderHostPlan(view, applied, caps, args.value('root')), stderr: '' };
  // §5: a plan with a conflict is a successful report; only --apply refuses it.
  if (!args.flag('apply')) return rendered(null);
  // Contract §2.0. Parsing has already refused every --apply whose question cannot be asked or answered.
  if (
    !args.flag('yes') &&
    !(await confirm(host.interaction, renderHostSummary(view, caps), view.remove ? REMOVAL_CONFIRMATION : CONFIRMATION))
  )
    return {
      exitCode: 0,
      stdout: document(
        [
          entry([words('Nothing was applied.')], { depth: 0, symbol: 'info' }, caps),
          entry(
            commandFacts('Apply with "', `${view.invocation} --apply --yes`, '".', 3, caps, [
              view.root,
              args.value('root'),
            ]),
            { depth: 0, symbol: 'step' },
            caps,
          ),
        ],
        { leadingBlank: true },
      ),
      stderr: '',
    };
  host.signal?.throwIfAborted();
  return rendered(applyHostSet(view, host.packageRoot, host.signal));
}
