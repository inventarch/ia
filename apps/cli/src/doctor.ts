/**
 * `ia doctor`: docs/specs/consumer-cli-contract/README.md §2.12.
 *
 * Five statuses, five count keys, one bucket per row, and no implicit repair: where a remedy exists this command
 * prints the exact command, and where the remedy is on the other binary it says so. `unknown` means a check could
 * not be performed and is never reported as `ok` — which is why every installation row is `unknown` without a
 * workspace rather than a cheerful pass.
 *
 * Host state is observed, never assumed (docs/specs/host-registration/README.md §7). `readInstalledState` with
 * `hosts: true` compares each host's ownership state against the files it wrote and against this installation's payload
 * pin: `registered` is `ok` and its detail says "written; not observed answering", because doctor never starts a server
 * and a written registration is not a server that answered; `stale` is `fail`, so doctor exits 1, and its detail names
 * each reason and the repair that works for it; no host state at all is `info`. Projection drift is read from the
 * receipt the projection apply wrote: one row per listed file that is missing or changed, one when the records render
 * another packet, one `ok` row when it found none of these, and one listing the legacy files it removed and the foreign
 * ones it left. A projection `ia project` wrote without a host registration is read the same way, its remedies naming
 * `ia project <host> --apply` as the install refresh's do (`projectionRerun`), and it leaves the host unregistered in
 * the briefing. An installation that carries no host payload is a note, not a crash: the release comparison is skipped
 * and the row says so. Observation is total — a malformed state file is a `fail` row, never an exception — and nothing
 * here writes, the host home included. Repairs are worded by `ia host`'s own `stateRepair` and `modifiedRepair`, so the
 * two verbs cannot disagree, and every `ia host` or `ia project` command printed carries `--root` when doctor was given
 * one.
 *
 * Doctor also adds an `implementations` row for the installed-implementation catalog of the payload this installation
 * pins, read through its release pins and checked against the handler bytes the payload ships, and a `join-<host>` row
 * per join receipt `ia host` recorded, compared with the catalog of the payload that host's registration names. Both
 * only read; no handler is imported or run.
 *
 * The support row compares an observed platform and version against the declaration at
 * docs/specs/host-registration/README.md §7. It says "matches the declared target", never "qualified", because
 * that declaration says the minimum must be validated before being advertised. A platform outside it is `warn`,
 * never `fail`, and the word "unsupported" is not used about it.
 *
 * The environment is a parameter rather than a read of the process, so this verb is testable.
 *
 * docs/specs/host-plugin-distribution/README.md §7.3 adds rows that exist with or without a workspace
 * (`doctor-user.ts`: install channel, IA home, Claude plugin, §11's cached update check and local language
 * compatibility, initialization decision) and, per host, a warning when
 * a registration pins its payload outside the current IA home (§3). `--host <id>` adds §8.2's `session` briefing and
 * §7.3's `nextActions` to the JSON envelope (`briefing.ts`); neither adds a write, so doctor stays read-only.
 *
 * docs/specs/registry/README.md §4 ("Doctor") adds a `registry-<provider>` row for each provider the
 * workspace's lock names in its requests and packages: the base §4's precedence chooses and the level that chose it.
 * The portable lock is read on its own, so a fresh clone, or an installation whose activation pointer is missing,
 * unusable or drifted from, keeps its rows. Choosing reads configuration files only, so doctor never contacts a
 * registry.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
// `within` judges nesting on disk, so a home or cache spelled in another case or normalization is still where it is.
import { pathKey, within } from '@inventarch/db';
import { decodeDistributionJson, INSTALL_PATHS } from '@inventarch/db/distribution';
import type { DistributionLock } from '@inventarch/db/distribution';
import { hostPayloadPath, legacyHostHome } from '@inventarch/distribution/host-home';
import { resolveIaHome } from '@inventarch/distribution/ia-home';
import type {
  ImplementationJoin,
  InstalledCatalog,
  InstalledImplementations,
} from '@inventarch/distribution/implementations';
import {
  INSTALLED_IMPLEMENTATIONS,
  JOINS,
  readInstalledImplementations,
  readJoins,
  registrationUntrusted,
  trustedPayload,
} from '@inventarch/distribution/implementations';
import type { HostTrust } from '@inventarch/distribution/implementations';
import { hostVerifier } from '@inventarch/distribution/host-observe';
import type { HostVerifier } from '@inventarch/distribution/host-observe';
import { observeProjection } from '@inventarch/distribution/projection';
import { observeHookRegistration } from '@inventarch/distribution/guard-registration';
import {
  createDestinationPolicy,
  DestinationRefusedError,
  registryChooser,
  registryLocation,
  systemResolver,
} from '@inventarch/distribution/registry';
import type { DestinationPolicy, Resolver } from '@inventarch/distribution/registry';
import type { HostObservation } from '@inventarch/distribution/services';
import {
  readInstalledState,
  readWorkspaceFile,
  readWorkspaceLock,
  sha256,
  validateWorkspace,
} from '@inventarch/distribution/services';
import { PACKET_MARKER } from '@inventarch/runtime';
import type { PacketReceipt } from '@inventarch/runtime';
import { brief } from './briefing.js';
import type { BriefInput } from './briefing.js';
import type { Channel } from './channel.js';
import type { Context, Extension, Host, Result } from './consumer.js';
import { extensionChecks } from './doctor-extensions.js';
import { discoverRoot, iaHomeOf } from './consumer.js';
import { approval, UNMAPPED } from './distribute.js';
import { userRows } from './doctor-user.js';
import type { UserFacts } from './doctor-user.js';
import { sourceProtectionCheck } from './doctor-authority.js';
import type { HostName } from './host-projection.js';
import { HOOK_KEPT, planRetirement, readReceipt, renderProjectionFor } from './host-projection.js';
import {
  HOST_LOCK,
  HOSTS_AREA,
  JOURNALS,
  MCP_PATH,
  modifiedRepair,
  pinnedRelease,
  projectedHosts,
  projectionFailure,
  projectionRepair,
  projectionRerun,
  projectionRerunArgv,
  recoverArgv,
  recoverCommand,
  rootedNext,
  SETTINGS,
  STATE,
  stateRepair,
} from './host.js';
import type { Pinned } from './host.js';
import type { Fix, Remedy } from './fix.js';
import { iaFix } from './fix.js';
import { codeOf } from './session.js';
import type { Capabilities, Field, SymbolName } from './render.js';
import { atom, document, entry, fieldRows, safeRootAdvice, safeRootArgv, sectionLabel, words } from './render.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'unknown' | 'info';
export type Section = 'Environment' | 'Workspace' | 'Installation';
export interface Check {
  readonly id: string;
  readonly section: Section;
  readonly title: string;
  readonly status: CheckStatus;
  readonly detail: string;
  readonly remedy: string | null;
  /** The runnable form of `remedy` (fix.ts), or null when the remedy is advice or there is none. */
  readonly fix: Fix | null;
}
export interface DoctorView {
  readonly checks: readonly Check[];
  readonly counts: Readonly<Record<CheckStatus, number>>;
  /** Host plugin distribution spec §7.3 and §8.2: present only when `--host` was given. */
  readonly briefing?: ReturnType<typeof brief>;
  /** What the user rows observed (doctor-user.ts), for an in-process caller such as the console; never printed. */
  readonly facts?: UserFacts;
}
export interface Runtime {
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
}
export interface DoctorRequest {
  readonly cwd: string;
  /** The supplied `--root`, or undefined to discover one. Absence is a check result, not a refusal (§2.12). */
  readonly root?: string | undefined;
  readonly packageRoot: string;
  readonly runtime: Runtime;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The user's home directory, used to resolve the IA home when IA_HOME (or its IA_HOST_HOME alias) is unset (host plugin distribution spec §3); the process's by default. */
  readonly home?: string | undefined;
  /** This ia's version, compared with the version the materialized plugin records (host plugin distribution spec §7.3). */
  readonly version?: string;
  /** `--host`: adds the §8.2 session briefing and §7.3 next actions for this host. */
  readonly host?: string | undefined;
  /** The clock a `declined-today` decision is compared against (§7.2); now by default. */
  readonly now?: Date;
  /** The install channel as observed (§5); detected from `packageRoot` when absent. The contract's examples supply it. */
  readonly channel?: Channel | undefined;
  /** Root-discovery observation; defaults to the real filesystem walk. Documentation fixtures supply an absent workspace. */
  readonly discover?: typeof discoverRoot;
  /** The extensions whose console state contributes checks (doctor-extensions.ts); none by default. */
  readonly extensions?: readonly Extension[];
  /** Whether git tracks a copy (handoff.ts `committed`); the console passes the one it remembers answers with. */
  readonly committed?: ((packageRoot: string) => boolean) | undefined;
  /** What the destination policy says of each registry base (`judgedRegistries`); without it none is judged. */
  readonly judged?: ReadonlyMap<string, DestinationRefusedError | null> | undefined;
  /** The command's destination policy; built from `env` and `home` when absent, as the console leaves it. */
  readonly destination?: DestinationPolicy | undefined;
}

/** The supported targets: Linux and Windows on x64 and macOS on arm64, on Node 22 with 22.22.0 the initial minimum; pnpm is contributor-only. */
export const SUPPORTED_TARGETS: readonly { readonly platform: string; readonly arch: string }[] = [
  { platform: 'linux', arch: 'x64' },
  { platform: 'win32', arch: 'x64' },
  { platform: 'darwin', arch: 'arm64' },
];
const PLATFORM_NAMES: Readonly<Record<string, string>> = { linux: 'Linux', win32: 'Windows', darwin: 'macOS' };
/** The declared target in words, built from the list the verdict reads, so the text cannot drift from the check. */
const targetNames = (): string => {
  const names = SUPPORTED_TARGETS.map(
    (target) => `${PLATFORM_NAMES[target.platform] ?? target.platform} ${target.arch}`,
  );
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '');
};
export const SUPPORTED_MAJOR = 22;
export const MINIMUM_NODE = '22.22.0';
const INSTALL_LOCK = '.ia/distributions/install-lock.json';
const CACHE = '.ia/distributions/cache';
const ARCHIVE = /^[a-f0-9]{64}\.ia\.tgz$/;

const versionOrder = (value: string): readonly number[] =>
  (/^v?\d+\.\d+\.\d+/.exec(value)?.[0] ?? '0.0.0').replace(/^v/, '').split('.').map(Number);
const atLeast = (value: string, minimum: string): boolean => {
  const left = versionOrder(value),
    right = versionOrder(minimum);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) > (right[index] ?? 0);
  }
  return true;
};
const count = (entries: readonly Check[]): Readonly<Record<CheckStatus, number>> => ({
  ok: entries.filter((check) => check.status === 'ok').length,
  warn: entries.filter((check) => check.status === 'warn').length,
  fail: entries.filter((check) => check.status === 'fail').length,
  unknown: entries.filter((check) => check.status === 'unknown').length,
  info: entries.filter((check) => check.status === 'info').length,
});

const environment = (request: DoctorRequest): readonly Check[] => {
  const { version, platform, arch } = request.runtime;
  const major = versionOrder(version)[0] ?? 0;
  const supported =
    SUPPORTED_TARGETS.some((target) => target.platform === platform && target.arch === arch) &&
    major === SUPPORTED_MAJOR &&
    atLeast(version, MINIMUM_NODE);
  const checks: Check[] = [
    {
      id: 'node',
      section: 'Environment',
      title: 'Node',
      status: major >= SUPPORTED_MAJOR ? 'ok' : 'fail',
      detail: `${version} on ${platform} ${arch}`,
      remedy: major >= SUPPORTED_MAJOR ? null : `Install Node ${SUPPORTED_MAJOR} (${MINIMUM_NODE} or later)`,
      fix: null,
    },
    {
      id: 'support-target',
      section: 'Environment',
      title: 'Support target',
      status: supported ? 'ok' : 'warn',
      detail: supported
        ? `${platform} ${arch} on Node ${major} matches the declared target`
        : `${platform} ${arch} on Node ${version} is outside the declared target of ${targetNames()} on Node ${SUPPORTED_MAJOR} from ${MINIMUM_NODE}; it is not qualified`,
      remedy:
        !supported && platform === 'darwin' && arch === 'x64'
          ? 'If this Mac has Apple silicon, this x64 build of Node runs under Rosetta: install the arm64 build. Intel Macs are outside the declared target.'
          : null,
      fix: null,
    },
  ];
  try {
    const catalogue = JSON.parse(readFileSync(resolve(request.packageRoot, 'assets/vocabulary.json'), 'utf8')) as {
      readonly words: readonly unknown[];
      readonly sourceDigest: string;
    };
    checks.push({
      id: 'vocabulary',
      section: 'Environment',
      title: 'Vocabulary',
      status: 'ok',
      detail: `${catalogue.words.length} words, source digest ${catalogue.sourceDigest.slice(0, 12)}`,
      remedy: null,
      fix: null,
    });
  } catch {
    checks.push({
      id: 'vocabulary',
      section: 'Environment',
      title: 'Vocabulary',
      status: 'unknown',
      detail: 'The shipped catalogue could not be read from this installation',
      remedy: 'Reinstall the package so assets/vocabulary.json travels with it',
      fix: null,
    });
  }
  // pnpm is a contributor requirement, not a consumer one, so its absence is never a verdict about this run.
  const agent = request.env['npm_config_user_agent'];
  const pnpm = agent === undefined ? undefined : /pnpm\/(\S+)/.exec(agent)?.[1];
  checks.push({
    id: 'package-manager',
    section: 'Environment',
    title: 'Package manager',
    status: 'info',
    detail:
      pnpm === undefined
        ? 'Not reported by this invocation; pnpm is a contributor requirement, not a consumer one'
        : `pnpm ${pnpm} invoked this command`,
    remedy: null,
    fix: null,
  });
  return checks;
};

const directory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

// ---- Host rows: host registration spec §7 ----------------------------------------------------------------------

const PAYLOAD = /^[a-f0-9]{64}$/;
const short = (digest: string | null): string => (digest === null ? 'unknown' : digest.slice(0, 12));
/**
 * An installation-section row; every host and projection row is one. A remedy given as text is advice (no fix); one
 * given as a `Remedy` carries its fix.
 */
const installation = (
  id: string,
  title: string,
  status: CheckStatus,
  detail: string,
  remedy: string | Remedy | null,
): Check => ({
  id,
  section: 'Installation',
  title,
  status,
  detail,
  remedy: typeof remedy === 'object' && remedy !== null ? remedy.remedy : remedy,
  fix: typeof remedy === 'object' && remedy !== null ? remedy.fix : null,
});
/** A recovery on the other binary's mechanism, which always carries its root: it writes without a preview. */
const recovery = (command: string, root: string): Remedy => ({
  remedy: recoverCommand(command, root),
  fix: iaFix(recoverArgv(command, root), 'repo').fix,
});

/**
 * How this report names `ia host` commands (the recoveries on the other binary always carry the root, quoted). With `--root` given, every command it prints carries it, in the form
 * `ia init --host` uses (`rootedNext`), so a remedy runs from any cwd; with a discovered root it is left out.
 */
interface Commands {
  /**
   * A remedy and its fix: the bare apply command, `ia host <host> --apply` unless `argv` (after `ia`) names another
   * (`projectionRerunArgv`).
   */
  readonly apply: (host: HostName, argv?: readonly string[]) => Remedy;
  /** Prose that quotes `"ia host <host> ..."` and `"ia project <host> ..."` commands. */
  readonly prose: (host: HostName, text: string) => string;
}
const commandsFor = (root: string | undefined): Commands => {
  const prose = (host: HostName, text: string): string => (root === undefined ? text : rootedNext(text, host, root));
  return {
    prose,
    apply: (host, argv = ['host', host, '--apply']) => {
      // The remedy is worded as it always was; the fix carries the root where `rootedNext` puts it, after the host.
      const remedy = prose(host, `"ia ${argv.join(' ')}"`).slice(1, -1);
      const rooted = root === undefined ? argv : [...argv.slice(0, 2), '--root', root, ...argv.slice(2)];
      return { remedy, fix: iaFix(rooted, 'repo').fix };
    },
  };
};

/**
 * Spec §3: the payload this installation pins, and whether the host home holds it. Cheap on purpose — one stat and one
 * directory listing, no verification (each host row verifies the payload its registration uses). A `.stage-*` directory
 * is an unfinished materialization, never a payload, so only 64-hex names are listed.
 */
function payloadRow(request: DoctorRequest, pinned: Pinned): Check {
  if (pinned.release === null)
    return installation(
      'host-payload',
      'Host payload',
      'info',
      `This installation carries no host payload (${pinned.code}); ia host cannot register a host, ` +
        'and registered releases are not compared',
      'Reinstall the package so assets/host travels with it',
    );
  let home: string;
  try {
    home = resolveIaHome(request.env, request.home ?? homedir()).home;
  } catch (error) {
    return installation(
      'host-payload',
      'Host payload',
      'unknown',
      `Not checked; ${codeOf(error, 'the IA home could not be resolved')}: IA_HOME must be absolute`,
      'Set IA_HOME to an absolute directory, or unset it to use ~/.ia.',
    );
  }
  const hosts = join(home, 'hosts');
  let others: string[] = [];
  try {
    others = readdirSync(hosts).filter((name) => PAYLOAD.test(name) && name !== pinned.release);
  } catch {
    others = [];
  }
  const noun = others.length === 1 ? 'payload' : 'payloads';
  const listed =
    others.length === 0 ? '' : `; ${others.length} other ${noun} there: ${others.sort().map(short).join(', ')}`;
  const present = directory(hostPayloadPath(home, pinned.release));
  const state = present ? 'present' : 'not materialized; ia host materializes it on apply';
  return installation(
    'host-payload',
    'Host payload',
    'info',
    `Release ${short(pinned.release)}, ${state} in ${hosts}${listed}`,
    null,
  );
}

/**
 * Spec §7: the host lock and the three host journals, as the install lock and journal have their rows. A held lock is
 * `warn`, because a live run holds it too; its recovery clears only a dead holder's. A journal is `fail`, because
 * every `ia host` plan refuses until its own recovery runs (`assertHostRegistrationIdle`).
 */
function hostTransactionRows(root: string): readonly Check[] {
  const held = existsSync(resolve(root, HOST_LOCK));
  return [
    installation(
      'host-lock',
      'Host lock',
      held ? 'warn' : 'info',
      held
        ? `${HOST_LOCK} is held by another ia host run or was left by a killed one; the remedy clears a dead holder's lock and refuses a live one`
        : 'Not held',
      held ? recovery('recover-host', root) : null,
    ),
    ...JOURNALS.filter(([path]) => existsSync(resolve(root, path))).map(([path, command]) =>
      installation(
        `host-journal:${path}`,
        'Host journal',
        'fail',
        `${path} exists; an ia host transaction was interrupted`,
        recovery(command, root),
      ),
    ),
  ];
}

/** Whether a user-owned JSON file the host set edits still parses; a file that is absent does. */
function parses(root: string, path: string): boolean {
  try {
    decodeDistributionJson(readFileSync(resolve(root, path), 'utf8'));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * `launcher-unverified` covers two different facts: a payload that fails verification, and one that verifies as another
 * release than the state recorded. `verify` is the report's one shared verification (`hostVerifier`, a memo), so it
 * answers exactly what observation saw without scanning the payload again: its failure, or the
 * release it verified as, which observation found differs from the recorded one.
 */
function unverified(cache: string | null, recorded: string | null, verify: HostVerifier): string {
  if (cache === null) return 'the payload fails verification';
  try {
    return `the payload at ${cache} verifies, but as release ${short(verify(cache).release)} rather than the recorded ${short(recorded)}`;
  } catch (error) {
    return `the payload at ${cache} fails verification (${codeOf(error, 'unreadable')})`;
  }
}

/**
 * Which ownership file `state-invalid` means. `observeHosts` reports an unreadable `<host>-workspace.json` with no
 * elements at all; otherwise it is the guard's state (Claude only) or the projection's, and the elements that were
 * still read tell those apart except when the guard was read and the projection was not.
 */
function unreadableStates(observed: HostObservation): readonly string[] {
  if (observed.elements.length === 0) return [STATE.mcp(observed.host)];
  if (observed.host !== 'claude' || !observed.elements.includes('hooks')) return [STATE.projection(observed.host)];
  if (observed.elements.includes('projection')) return [STATE.hooks];
  return [STATE.hooks, STATE.projection(observed.host)];
}

/**
 * The repair a stale host needs before `ia host <host> --apply` can succeed, worded as `ia host` words it
 * (`stateRepair`, `modifiedRepair`, `projectionRepair`), or '' when the remedy alone converges.
 */
function repairOf(root: string, observed: HostObservation): string {
  const host = observed.host,
    apply = `ia host ${host} --apply`;
  if (observed.reasons.includes('state-invalid')) {
    const [first, second] = unreadableStates(observed);
    if (second === undefined) return stateRepair(host, first!, apply) ?? '';
    return (
      `One of ${first} and ${second} cannot be read. ` +
      `If it is the first: ${stateRepair(host, first!, apply)} If it is the second: ${stateRepair(host, second, apply)}`
    );
  }
  // A file that no longer parses is repaired by making it parse; apply then names anything left to do.
  const unparsed = [
    ...(host !== 'codex' && observed.reasons.includes('mcp-modified') && !parses(root, MCP_PATH[host])
      ? [MCP_PATH[host]]
      : []),
    ...(observed.reasons.includes('guard-modified') && !parses(root, SETTINGS) ? [SETTINGS] : []),
  ];
  if (unparsed.length > 0) return `Make ${unparsed.join(' and ')} parse as JSON, then run "${apply}".`;
  const modified = [
    ...(observed.reasons.includes('mcp-modified') ? (['mcp'] as const) : []),
    ...(observed.reasons.includes('guard-modified') ? (['hooks'] as const) : []),
  ];
  // The remedy's apply retires the steward guard, so a guard group changed by hand alone is deleted first, as `ia host`
  // names it; an MCP entry changed by hand still needs the removal and a new registration.
  if (modified.length === 0) return '';
  return modified.includes('mcp') ? modifiedRepair(host, modified) : projectionRepair(host, SETTINGS, apply);
}

/** A stale host: each reason as a fact, then the repair that works first, where the remedy alone would refuse. */
function staleDetail(root: string, observed: HostObservation, pinned: Pinned, verify: HostVerifier): string {
  const facts = observed.reasons.map((reason): string => {
    switch (reason) {
      case 'release':
        return `registered for release ${short(observed.release)}; this installation pins ${short(pinned.release)}`;
      case 'launcher-missing':
        return `launcher ${observed.launcher} is missing`;
      case 'launcher-unverified':
        return unverified(observed.cache, observed.release, verify);
      case 'mcp-modified':
        return `${MCP_PATH[observed.host]} does not hold the ia-workspace entry ia host writes for this registration`;
      case 'guard-modified':
        return `${SETTINGS} does not hold the IA guard group an earlier ia host wrote for this registration`;
      case 'guard-form':
        return `${SETTINGS} holds the IA guard group in a form ia host no longer writes; re-applying retires it`;
      case 'node-missing':
        return 'the Node executable the registration runs no longer exists; the remedy records the running one';
      case 'guard-release':
        return 'the guard pins a different release from the MCP entry';
      case 'guard-launcher':
        return "the guard's launcher is missing or fails verification";
      case 'state-invalid':
        return `an ownership file under ${HOSTS_AREA} cannot be read`;
    }
  });
  const repair = repairOf(root, observed);
  return `stale (${observed.reasons.join(', ')}): ${facts.join('; ')}.${repair === '' ? '' : ` ${repair}`}`;
}

function hostRow(
  root: string,
  observed: HostObservation,
  pinned: Pinned,
  commands: Commands,
  verify: HostVerifier,
): Check {
  const host = observed.host;
  // Written is all doctor can know: it never starts a server, so it never says one answered (spec §7).
  if (observed.status === 'registered')
    return installation(
      `host-${host}`,
      `Host ${host}`,
      'ok',
      `registered (${observed.elements.join(', ')}); written; not observed answering; cache ${observed.cache}`,
      null,
    );
  const detail = commands.prose(host, staleDetail(root, observed, pinned, verify));
  return installation(`host-${host}`, `Host ${host}`, 'fail', detail, commands.apply(host));
}

/** Generation's own reason beside a kept group's, as a trailing clause, or nothing. */
const keptBeside = (reason: string): string => {
  const other = reason
    .split('; ')
    .filter((part) => part !== HOOK_KEPT)
    .join('; ');
  return other === '' ? '' : ` (${other})`;
};
/**
 * Host registration spec §7: the projection rows for one host that owns a projection, read from the receipt
 * `applyHostProjection` wrote. Each file it lists is compared with the disk: `missing` is what the next apply writes
 * again, `changed` (a hand edit) makes apply refuse, so it fails and names the repair `ia host` does. The receipt's
 * packet digest is compared with a fresh render: another packet is `outdated`, and a render that fails is `unknown`.
 * With none of these, one `ok` row says the projection has no drift. The legacy files it
 * removed and the foreign files it left are listed in one info row and never checked. No receipt — a projection
 * written by a 1.x release, or a receipt deleted — is `unknown`, and the remedy writes one. The ownership state and
 * the files it lists are read as `ia host` reads them first, so a file apply would refuse to read is a fail row here
 * too. Every remedy names `projectionRerun`'s apply, as the install refresh does: `ia host <host> --apply` for a
 * registered host, `ia project <host> --apply` for a projection without a registration. Never throws: a failure to
 * observe is itself a row.
 */
function projectionRows(root: string, host: HostName, commands: Commands): readonly Check[] {
  const title = `Projection ${host}`,
    checks: Check[] = [],
    rerun = projectionRerun(root, host),
    apply = commands.apply(host, projectionRerunArgv(root, host));
  // A file the mechanism cannot read: the ownership state, a managed file, or the receipt, located at that file.
  const unreadable = (error: unknown, fallback: string): Check => {
    const failure = projectionFailure(error, root, host, rerun);
    const path = failure.where?.path ?? fallback,
      repair = failure.next ?? projectionRepair(host, path, rerun, codeOf(error, ''));
    const detail = commands.prose(host, `${path} cannot be read (${codeOf(error, 'an unexpected error')}). ${repair}`);
    return installation(
      path === STATE.projection(host) ? `projection-${host}` : `projection-${host}:${path}`,
      title,
      'fail',
      detail,
      apply,
    );
  };
  let observedDrift: ReturnType<typeof observeProjection>, hookDrift: ReturnType<typeof observeHookRegistration>;
  try {
    planRetirement(root, host);
    observedDrift = observeProjection({ root, host, artifacts: null, marker: PACKET_MARKER });
    // The hook groups the workspace owns: read-only, as the planner reads them.
    hookDrift = host === 'claude' ? observeHookRegistration(root) : [];
  } catch (error) {
    return [unreadable(error, STATE.projection(host))];
  }
  let receipt: ReturnType<typeof readReceipt>;
  try {
    receipt = readReceipt(root, host);
  } catch (error) {
    return [unreadable(error, STATE.receipt(host))];
  }
  if (receipt === null) {
    const changed = observedDrift.filter((row) => row.drift === 'changed');
    return [
      ...changed.map(({ path }) =>
        installation(
          `projection-${host}:${path}`,
          title,
          'fail',
          `${path} changed since the projection apply wrote it; move or delete it, then run the remedy`,
          apply,
        ),
      ),
      installation(
        `projection-${host}`,
        title,
        'unknown',
        `No receipt at ${STATE.receipt(host)}: this projection was written before receipts, or its receipt was deleted${changed.length ? '; repair the changed files before writing a receipt' : '; the remedy writes one'}`,
        apply,
      ),
    ];
  }
  for (const file of receipt.files) {
    const id = `projection-${host}:${file.path}`;
    let digest: string | null;
    try {
      digest = existsSync(resolve(root, file.path)) ? sha256(readWorkspaceFile({ root, path: file.path })) : null;
    } catch (error) {
      checks.push(unreadable(error, file.path));
      continue;
    }
    if (digest === null)
      checks.push(installation(id, title, 'warn', `${file.path} missing; the remedy writes it again`, apply));
    else if (digest !== file.sha256)
      checks.push(
        installation(
          id,
          title,
          'fail',
          `${file.path} changed since the projection apply wrote it; move or delete it, then run the remedy`,
          apply,
        ),
      );
  }
  // A group deleted, changed or duplicated by hand is one apply refuses to put back on its own: the remedy removes the
  // registration, and the next apply registers the workspace's hooks again.
  const reregister = commands.apply(host, ['host', host, '--remove', '--apply']),
    again = `"ia host ${host} --apply" then registers the workspace's hooks again`;
  for (const { hook, drift } of hookDrift)
    checks.push(
      drift === 'foreign'
        ? installation(
            `projection-${host}-hook:${hook}`,
            title,
            'warn',
            `${SETTINGS} holds a guard hook group for ${hook}, which this workspace's registration does not own; it is left in place and may still enforce protection. Explicit host removal refuses until you delete only this unowned group manually, preserving every other group and setting.`,
            null,
          )
        : installation(
            `projection-${host}-hook:${hook}`,
            title,
            'fail',
            commands.prose(
              host,
              drift === 'missing'
                ? `the hook group for ${hook} was deleted from ${SETTINGS}, which apply does not put back on its own; the remedy removes the registration, and ${again}`
                : `the hook group for ${hook} in ${SETTINGS} changed since it was registered, or appears twice; delete only that group, then run the remedy, which removes the registration, and ${again}`,
            ),
            reregister,
          ),
    );
  // An authored @hook the last apply could not register guards nothing: `ia host` registers it, or, where
  // disableAllHooks turned hooks off, nothing does until that setting changes.
  // A kept group is the other way round: an obsolete group that still guards, until hooks are back on or the payload
  // it was registered against is materialized again; no command is sure to remove it.
  for (const row of receipt.unsupported ?? [])
    if (row.word === 'hook')
      checks.push(
        row.reason.includes(HOOK_KEPT)
          ? installation(
              `projection-${host}-hook:${row.identity}`,
              title,
              'warn',
              commands.prose(
                host,
                `the hook group for ${row.identity} stays in ${SETTINGS} though no registrable hook claims it any more: the next "ia host ${host} --apply" removes it once hooks are back on, or while they are off once it materializes the payload the group was registered against${keptBeside(row.reason)}`,
              ),
              null,
            )
          : installation(
              `projection-${host}-hook:${row.identity}`,
              title,
              'warn',
              commands.prose(host, `the authored @hook ${row.identity} guards nothing: ${row.reason}`),
              row.reason.includes('disableAllHooks') ? null : commands.apply(host, ['host', host, '--apply']),
            ),
      );
  try {
    const rendered = renderProjectionFor(root, host),
      current = rendered.receipt.packetDigest;
    if (current !== receipt.packetDigest)
      checks.push(
        installation(
          `projection-${host}-packet`,
          title,
          'warn',
          `outdated: the current records render packet ${short(current)}; the receipt names ${short(receipt.packetDigest)}`,
          apply,
        ),
      );
    // The generated files the records render now against the ones the receipt lists; a receipt from before authored
    // generation lists none, so it is outdated where the records generate any, never an error.
    const rows = (list: PacketReceipt['generated']) =>
      JSON.stringify((list ?? []).map(({ identity, path, sha256 }) => [identity, path, sha256]));
    if (rows(rendered.receipt.generated) !== rows(receipt.generated))
      checks.push(
        installation(
          `projection-${host}-generated`,
          title,
          'warn',
          receipt.generated === undefined
            ? `outdated: the receipt predates authored generation, and the records render ${rendered.receipt.generated?.length ?? 0} generated files`
            : `outdated: the records render other generated files (${rendered.receipt.generated?.length ?? 0}) than the ${receipt.generated.length} the receipt lists`,
          apply,
        ),
      );
  } catch (error) {
    // Without a rendering, hand edits and missing files are still observed; only `outdated` cannot be.
    const why = codeOf(error, 'the projection could not be rendered');
    checks.push(
      installation(
        `projection-${host}-render`,
        title,
        'unknown',
        `Not compared with the current records; ${why}`,
        iaFix(['validate'], 'none'),
      ),
    );
  }
  if (checks.length === 0)
    checks.push(
      installation(
        `projection-${host}`,
        title,
        'ok',
        `No drift: the ${receipt.files.length} files ${STATE.receipt(host)} lists are as written, and the records render the packet it names (${short(receipt.packetDigest)})`,
        null,
      ),
    );
  const left = [
    ...(receipt.removed.length === 0 ? [] : [`removed ${receipt.removed.map((file) => file.path).join(', ')}`]),
    ...(receipt.foreign.length === 0 ? [] : [`foreign, left in place: ${receipt.foreign.join(', ')}`]),
  ];
  if (left.length > 0)
    checks.push(
      installation(
        `projection-${host}-receipt`,
        title,
        'info',
        `The last apply ${left.join('; ')}; listed, not checked`,
        null,
      ),
    );
  return checks;
}

/**
 * Spec §7's rows for a workspace whose installed state could be read. A host `ia project` projected without a
 * registration owns a projection state (`projectedHosts`) but no registration, which `observeHosts` does not report,
 * so its projection rows follow the registered hosts' rows, or the `Host` row when none is registered.
 */
function hostRows(
  root: string,
  observed: readonly HostObservation[],
  pinned: Pinned,
  commands: Commands,
  verify: HostVerifier,
): readonly Check[] {
  const projected = projectedHosts(root)
    .filter((host) => !observed.some((row) => row.host === host))
    .flatMap((host) => projectionRows(root, host, commands));
  if (observed.length === 0) {
    const none = 'No host registered; run "ia host claude" or "ia host codex" to plan one';
    return [
      installation('host', 'Host', 'info', commands.prose('codex', commands.prose('claude', none)), null),
      ...projected,
    ];
  }
  return [
    ...observed.flatMap((host) => [
      hostRow(root, host, pinned, commands, verify),
      ...(host.elements.includes('projection') ? projectionRows(root, host.host, commands) : []),
    ]),
    ...projected,
  ];
}

/**
 * Host plugin distribution spec §3 and §7.3 `ia-home` warn: a registration made before the IA home moved still pins its
 * payload where it was materialized, usually the per-OS data directory that was the legacy host home. It keeps working,
 * so the row warns; re-applying materializes the payload in the current home and re-pins it. No command moves or
 * deletes the old one.
 */
function movedRows(request: DoctorRequest, observed: readonly HostObservation[], commands: Commands): readonly Check[] {
  const user = request.home ?? homedir();
  let home: string;
  try {
    home = resolveIaHome(request.env, user).home;
  } catch {
    return []; // The ia-home row already fails with the reason.
  }
  const legacy = legacyHostHome(request.env, process.platform, user);
  return observed.flatMap((host) =>
    host.cache === null || inside(home, host.cache)
      ? []
      : [
          installation(
            `ia-home-moved-${host.host}`,
            'IA home moved',
            'warn',
            `Host ${host.host} pins its payload under ${host.cache}, outside the IA home ${home}${inside(legacy, host.cache) ? ' (the per-OS location earlier releases used)' : ''}`,
            commands.apply(host.host),
          ),
        ],
  );
}

// ---- Installed implementations ---------------------------------------------------------------------------------

/** One read of a payload's catalog: the catalog, or the refusal that kept it from being read. */
type CatalogRead =
  | { readonly ok: true; readonly value: InstalledCatalog }
  | { readonly ok: false; readonly error: unknown };
/**
 * Reads each payload's catalog once per report: the catalog row and a join row usually name the same payload, and the
 * payload is verified through `verify`, the one verification the host rows share.
 */
function catalogReader(verify: HostVerifier): (directory: string, release: string) => CatalogRead {
  const seen = new Map<string, CatalogRead>();
  return (directory, release) => {
    const key = `${release}\u0000${directory}`;
    let read = seen.get(key);
    if (read === undefined) {
      try {
        read = { ok: true, value: readInstalledImplementations(directory, release, verify) };
      } catch (error) {
        read = { ok: false, error };
      }
      seen.set(key, read);
    }
    return read;
  };
}
const refusalText = (error: unknown): string =>
  `${codeOf(error, 'IA-CLI-FAILED')}: ${error instanceof Error ? error.message : String(error)}`;
/** A present catalog's operations in words: each with its handler and shipped bytes, or why it is unavailable or revoked. */
function operationFacts(catalog: InstalledImplementations): string {
  if (catalog.operations.length === 0) return 'no installed operations';
  return catalog.operations
    .map((operation) =>
      operation.status === 'available'
        ? `${operation.id} available (handler ${operation.handler}, shipped bytes ${short(operation.digest)})`
        : `${operation.id} ${operation.status} (${operation.reason})`,
    )
    .join('; ');
}

/**
 * The installed-implementation catalog of the payload this installation pins, as the IA home holds it.
 * Present is `ok`, or `warn` when it lists an operation unavailable or revoked; a payload that carries no catalog (one built
 * before the catalog existed) is an `info` note, and so is one not materialized yet. A payload that fails host
 * verification (a file its inventory does not list, a missing or changed one, a link), or a catalog whose pins disagree
 * with it, is `fail`, as its host row is: the payload is damaged, and its repair deletes the payload directory so the
 * remedy materializes it again. Never throws, and only reads: no handler is imported or run.
 */
function catalogRow(
  request: DoctorRequest,
  pinned: Pinned,
  read: ReturnType<typeof catalogReader>,
  observed: readonly HostObservation[],
  commands: Commands,
): Check {
  const id = 'implementations',
    title = 'Implementations';
  if (pinned.release === null)
    return installation(id, title, 'info', 'Not checked; this installation carries no host payload', null);
  let home: string;
  try {
    home = resolveIaHome(request.env, request.home ?? homedir()).home;
  } catch (error) {
    return installation(
      id,
      title,
      'unknown',
      `Not checked; ${codeOf(error, 'the IA home could not be resolved')}`,
      null,
    );
  }
  const payload = hostPayloadPath(home, pinned.release);
  if (!directory(payload))
    return installation(
      id,
      title,
      'info',
      `Release ${short(pinned.release)} is not materialized; ia host materializes it, with its installed-implementation catalog, on apply`,
      null,
    );
  const result = read(payload, pinned.release);
  if (!result.ok) {
    const host = observed[0]?.host ?? 'claude';
    return installation(
      id,
      title,
      'fail',
      commands.prose(
        host,
        `${INSTALLED_IMPLEMENTATIONS} in ${payload} fails verification (${refusalText(result.error)}). Delete ${payload}, then run "ia host ${host} --apply" to materialize it again.`,
      ),
      commands.apply(host),
    );
  }
  const catalog = result.value;
  if (catalog.status === 'unavailable')
    return installation(id, title, 'info', `Unavailable in release ${short(pinned.release)}: ${catalog.reason}`, null);
  const degraded = catalog.operations.some((operation) => operation.status !== 'available');
  return installation(
    id,
    title,
    degraded ? 'warn' : 'ok',
    `Catalog ${short(catalog.digest)} in release ${short(catalog.release)} (${catalog.version}): ${operationFacts(catalog)}; ` +
      `${catalog.evaluators.entries.length} installed evaluators beside the built-ins; listed, nothing run`,
    null,
  );
}

/**
 * The trust `ia validate` binds a join through: the payload this installation pins, in the IA home the request
 * resolves; null when it pins none or the home cannot be resolved.
 */
function doctorTrust(request: DoctorRequest, pinned: Pinned): HostTrust | null {
  if (pinned.release === null) return null;
  try {
    return { home: resolveIaHome(request.env, request.home ?? homedir()).home, release: pinned.release };
  } catch {
    return null;
  }
}
/**
 * One row per consumer join `.ia/distributions/hosts/joins.json` records, compared with the catalog of the payload this
 * installation pins, as `ia validate` binds through it: a registration of another release or naming another directory,
 * or another spelling of it, is `warn` with the apply that registers this installation's payload, and nothing it names
 * is opened. `ok` (present) when the join names that catalog, digest and release; `warn` (drifted) when it names
 * another, when that payload carries none, or when the consumer is not registered, each naming the apply that records
 * or drops the join; `unknown` when the registration or its catalog cannot be read, which the host row reports. A
 * registered host with no join is an `info` row (unavailable) naming the apply that records one. Receipts that cannot
 * be read are `fail`, repaired by deleting them. Never throws, and only reads.
 */
function joinRows(
  root: string,
  observed: readonly HostObservation[],
  read: ReturnType<typeof catalogReader>,
  commands: Commands,
  trust: HostTrust | null,
): readonly Check[] {
  const trusted = trust === null ? null : trustedPayload(trust);
  let joins: readonly ImplementationJoin[];
  try {
    joins = readJoins(root) ?? [];
  } catch (error) {
    const host = observed[0]?.host ?? 'claude';
    return [
      installation(
        'joins',
        'Joins',
        'fail',
        commands.prose(
          host,
          `${JOINS} cannot be read (${refusalText(error)}). Delete ${JOINS}, then run "ia host ${host} --apply".`,
        ),
        commands.apply(host),
      ),
    ];
  }
  const rows: Check[] = joins.map((join): Check => {
    const id = `join-${join.consumer}`,
      title = `Join ${join.consumer}`,
      joined = `${join.implementation} ${join.version} (catalog ${short(join.digest)}, release ${short(join.release)}) at consumer revision ${short(join.consumerRevision)}`;
    const host = observed.find((row) => row.host === join.consumer);
    if (host === undefined) {
      const remove = ['host', join.consumer, '--remove', '--apply'];
      return installation(
        id,
        title,
        'warn',
        commands.prose(
          join.consumer,
          `drifted: joined ${joined}, but host ${join.consumer} is not registered; "ia ${remove.join(' ')}" drops the join`,
        ),
        commands.apply(join.consumer, remove),
      );
    }
    if (host.cache === null || host.release === null)
      return installation(
        id,
        title,
        'unknown',
        `Not compared; joined ${joined}; the registration cannot be read`,
        null,
      );
    if (trusted === null)
      return installation(
        id,
        title,
        'unknown',
        `Not compared; joined ${joined}; this installation pins no host payload, so it trusts no registration`,
        null,
      );
    const untrusted = registrationUntrusted(trusted, host.host, { cache: host.cache, release: host.release }, null);
    if (untrusted !== null)
      return installation(id, title, 'warn', `drifted: joined ${joined}; ${untrusted}`, commands.apply(join.consumer));
    const result = read(trusted.payload, trusted.release);
    if (!result.ok)
      return installation(
        id,
        title,
        'unknown',
        `Not compared; joined ${joined}; the registered payload's catalog cannot be verified (${codeOf(result.error, 'unreadable')})`,
        null,
      );
    const current = result.value;
    const drift =
      current.status === 'unavailable'
        ? `the registered payload carries none: ${current.reason}`
        : current.digest !== join.digest || current.release !== join.release
          ? `the registered payload carries catalog ${short(current.digest)} in release ${short(current.release)}`
          : null;
    return drift === null
      ? installation(id, title, 'ok', `present: joined ${joined}, the catalog the registered payload carries`, null)
      : installation(id, title, 'warn', `drifted: joined ${joined}; ${drift}`, commands.apply(join.consumer));
  });
  for (const host of observed)
    if (!joins.some((join) => join.consumer === host.host))
      rows.push(
        installation(
          `join-${host.host}`,
          `Join ${host.host}`,
          'info',
          `unavailable: no join recorded for host ${host.host}; the remedy records one when its payload carries a catalog`,
          commands.apply(host.host),
        ),
      );
  return rows;
}

// ---- Registry rows: registry spec §4 ---------------------------------------------------------------------------

/**
 * One row per provider the lock names, in provider order. One chooser serves the report, as for any command that
 * chooses for several ids (`registryChooser`), so a configuration file that reads cleanly is read once; a refusal is
 * not cached, so a file that refuses does so again for each provider. A refusal is a warning, not a failure: the
 * installed generation is intact, and only the next install, update or restore that routes through registries
 * refuses. An unmapped provider's remedy is the one `ia install` names, so the two verbs cannot disagree; any other
 * refusal keeps the service's code and message in its detail.
 */
const lockedProviders = (lock: DistributionLock): ReadonlyMap<string, string> => {
  // The first id of each provider stands for it; a refusal names that id.
  const providers = new Map<string, string>();
  for (const id of [
    ...lock.requests.map((dependency) => dependency.id),
    ...lock.packages.map((locked) => locked.id),
  ].sort()) {
    const provider = id.split('/')[0]!;
    if (!providers.has(provider)) providers.set(provider, id);
  }
  return providers;
};
function registryRows(request: DoctorRequest, root: string, lock: DistributionLock): readonly Check[] {
  const choose = registryChooser({ root, env: request.env, cwd: request.cwd, home: request.home ?? homedir() }),
    destination = request.destination ?? createDestinationPolicy({ env: request.env, home: request.home ?? homedir() });
  return [...lockedProviders(lock)]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([provider, id]) => {
      try {
        const choice = choose(id);
        const base = registryLocation(choice.base),
          refused = request.judged?.get(base);
        if (refused instanceof DestinationRefusedError)
          return installation(
            `registry-${provider}`,
            `Registry ${provider}`,
            'warn',
            `${refused.code}: ${refused.message}`,
            `${approval(refused)}.`,
          );
        const url = choice.base.kind === 'https' ? new URL(base) : null,
          unproxied = url === null ? null : destination.unproxied(url);
        // Only the repository's own choice is called out: every other level is the operator's, or the built-in default.
        const unchecked =
          url !== null && choice.level === 'workspace' && refused === undefined && !destination.approves(url)
            ? `; ${url.hostname}:${url.port || '443'} is not approved as a private registry, and its address was not checked`
            : '';
        const detail = `${base} (from ${choice.level}: ${choice.source})${unchecked}${unproxied === null ? '' : `; ${unproxied}`}`;
        return installation(`registry-${provider}`, `Registry ${provider}`, 'info', detail, null);
      } catch (error) {
        const code = codeOf(error, 'IA-CLI-FAILED'),
          message = error instanceof Error ? error.message : String(error);
        // A Node error's message already starts with its code ("EACCES: permission denied, open …").
        const detail = message.startsWith(`${code}: `) ? message : `${code}: ${message}`;
        return installation(
          `registry-${provider}`,
          `Registry ${provider}`,
          'warn',
          detail,
          code === 'IA-DIST-REGISTRY-UNMAPPED' ? UNMAPPED : null,
        );
      }
    });
}

/**
 * The workspace's portable lock, whose requests and packages name the providers. It is read on its own rather than taken
 * from the installed generation, which a fresh clone does not have yet and which cannot be read when the activation
 * pointer is missing or unusable or the lock drifted from it. An absent lock names no provider. A lock that cannot be
 * read names none either and adds no row, as before. The generation row is then `unknown`, but its detail carries only
 * the code of the installed-state read, so nothing in the report names the lock.
 */
function portableLock(root: string): DistributionLock | undefined {
  try {
    return readWorkspaceLock({ root });
  } catch {
    return undefined;
  }
}

/** A typed doctor's whole wait for registry hosts to resolve, and the most distinct hosts it looks up. */
const RESOLVE_MS = 2000,
  LOOKUPS = 16;
/**
 * The destination policy, and what it says of each locked provider's HTTPS registry base (registry spec §5.1), by URL:
 * the refusal, or null when `ia install` may contact it; a base that was not judged is absent. No registry is contacted.
 * Without `lookups` no name is resolved, so only literal and approved hosts are judged. With it, each distinct host is
 * looked up once, one at a time, because a system lookup cannot be cancelled: at most one outlives the answer.
 */
async function judgedRegistries(
  request: DoctorRequest,
  host: Pick<Host, 'resolve' | 'signal'>,
  lookups: boolean,
): Promise<Required<Pick<DoctorRequest, 'destination' | 'judged'>>> {
  const resolver = host.resolve ?? systemResolver,
    answers = new Map<string, ReturnType<Resolver>>(),
    judged = new Map<string, DestinationRefusedError | null>();
  const destination = createDestinationPolicy({
    env: request.env,
    home: request.home,
    resolve: async (name) => {
      const known = answers.get(name);
      if (known !== undefined) return known;
      if (answers.size >= (lookups ? LOOKUPS : 0)) throw new Error(`${name} was not looked up`);
      const answer = resolver(name);
      answers.set(name, answer);
      return answer;
    },
  });
  const { root } = doctorRoot(request),
    lock = root === undefined ? undefined : portableLock(root);
  if (root === undefined || lock === undefined) return { destination, judged };
  const choose = registryChooser({ root, env: request.env, cwd: request.cwd, home: request.home ?? homedir() }),
    timeout = AbortSignal.timeout(RESOLVE_MS),
    signal = host.signal === undefined ? timeout : AbortSignal.any([timeout, host.signal]);
  for (const id of lockedProviders(lock).values()) {
    if (signal.aborted) break;
    try {
      const { base } = choose(id);
      if (base.kind !== 'https' || judged.has(base.url)) continue;
      const url = new URL(base.url);
      if (!destination.approves(url)) await destination.admit(url, signal, base.url);
      judged.set(base.url, null);
    } catch (error) {
      // An unresolved host is not judged, and the registry row reports a configuration that refuses.
      if (error instanceof DestinationRefusedError) judged.set(registryLocation(choose(id).base), error);
    }
  }
  return { destination, judged };
}

import { sourceBindingRows } from './doctor-mounts.js';

/** The `--root` supplied, or the workspace discovered from the cwd, at its real path when it is a directory. */
function doctorRoot(request: DoctorRequest): {
  readonly supplied: string | undefined;
  readonly root: string | undefined;
} {
  const supplied =
    request.root === undefined
      ? undefined
      : isAbsolute(request.root)
        ? resolve(request.root)
        : resolve(request.cwd, request.root);
  // A supplied or discovered root opens at its real path, as the workspace verbs open it (`requireRoot`).
  const found = supplied ?? (request.discover ?? discoverRoot)(request.cwd, iaHomeOf(request.env, request.home));
  return { supplied, root: found !== undefined && directory(found) ? realpathSync(found) : found };
}

export function collectDoctor(request: DoctorRequest): DoctorView {
  const checks: Check[] = [...environment(request)];
  const { supplied, root } = doctorRoot(request);
  const usable = root !== undefined && directory(root);
  checks.push({
    id: 'root',
    section: 'Workspace',
    title: 'Root',
    status: usable ? 'ok' : 'warn',
    detail: usable
      ? root
      : supplied === undefined
        ? 'No .ia/src directory here or in any parent'
        : `${supplied} is not an existing directory`,
    ...(usable ? { remedy: null, fix: null } : iaFix(['init'], 'repo')),
  });
  if (usable) checks.push(...sourceBindingRows(root));
  const pending = usable && existsSync(resolve(root, INSTALL_PATHS.pending));
  const pinned = pinnedRelease(request.packageRoot);
  // One verification per payload directory for the whole report: host, catalog and join rows share it.
  const verify = hostVerifier();
  // The observed hosts, or the code that kept the installed state from being read; undefined until it is read.
  let observed: readonly HostObservation[] | string | undefined;
  const unchecked = (id: string, section: Section, title: string, why: string): Check => ({
    id,
    section,
    title,
    status: 'unknown',
    detail: `Not checked; ${why}`,
    remedy: null,
    fix: null,
  });
  if (!usable) checks.push(unchecked('records', 'Workspace', 'Records', 'no workspace'));
  else if (pending)
    checks.push(unchecked('records', 'Workspace', 'Records', 'installation recovery is required first'));
  else {
    try {
      const admission = validateWorkspace({ root });
      const errors = admission.findings.filter((finding) => finding.severity === 'error').length;
      const warnings = admission.findings.filter((finding) => finding.severity === 'warning').length;
      checks.push({
        id: 'records',
        section: 'Workspace',
        title: 'Records',
        status: errors === 0 ? 'ok' : 'fail',
        detail: `${admission.records} records, ${errors} errors, ${warnings} warnings at revision ${admission.revision.slice(0, 12)}`,
        ...(errors === 0 ? { remedy: null, fix: null } : iaFix(['validate'], 'none')),
      });
    } catch (error) {
      checks.push({
        id: 'records',
        section: 'Workspace',
        title: 'Records',
        status: 'unknown',
        detail: `Not checked; ${codeOf(error, 'the workspace could not be read')}`,
        remedy: null,
        fix: null,
      });
    }
  }

  if (usable && !pending) checks.push(sourceProtectionCheck(root));
  else
    checks.push(
      unchecked(
        'source-protection',
        'Workspace',
        'Source protection',
        pending ? 'installation recovery is required first' : 'no workspace',
      ),
    );

  if (!usable) {
    for (const [id, title] of [
      ['generation', 'Generation'],
      ['pending', 'Pending state'],
      ['install-lock', 'Install lock'],
      ['cache', 'Cache'],
    ] as const)
      checks.push(unchecked(id, 'Installation', title, 'no workspace'));
  } else {
    if (pending)
      checks.push(unchecked('generation', 'Installation', 'Generation', 'installation recovery is required first'));
    else {
      try {
        // Spec §7: hosts are observed against this installation's pin; without one, the release comparison is skipped.
        const installed = readInstalledState({ root, hosts: true, hostRelease: pinned.release, verify });
        observed = installed.hosts ?? [];
        checks.push({
          id: 'generation',
          section: 'Installation',
          title: 'Generation',
          status: 'info',
          detail:
            installed.pointer === undefined
              ? 'None installed'
              : `${installed.pointer.generation.slice(0, 12)}, counter ${installed.pointer.counter}`,
          remedy: null,
          fix: null,
        });
      } catch (error) {
        observed = codeOf(error, 'the installed state could not be read');
        checks.push({
          id: 'generation',
          section: 'Installation',
          title: 'Generation',
          status: 'unknown',
          detail: `Not checked; ${observed}`,
          ...recovery('recover', root),
        });
      }
      // Registry spec §4: after the generation row, the registry each provider in the workspace's lock routes to. An
      // interrupted apply has none yet, because its recovery may put the previous lock back.
      const lock = portableLock(root);
      if (lock !== undefined) checks.push(...registryRows(request, root, lock));
    }
    checks.push({
      id: 'pending',
      section: 'Installation',
      title: 'Pending state',
      status: pending ? 'fail' : 'ok',
      detail: pending ? `${INSTALL_PATHS.pending} exists; an apply was interrupted` : 'No interrupted transaction',
      ...(pending ? recovery('recover', root) : { remedy: null, fix: null }),
    });
    const held = existsSync(resolve(root, INSTALL_LOCK));
    checks.push({
      id: 'install-lock',
      section: 'Installation',
      title: 'Install lock',
      status: held ? 'warn' : 'info',
      detail: held ? `${INSTALL_LOCK} is held by another installer or was left behind` : 'Not held',
      ...(held ? recovery('recover', root) : { remedy: null, fix: null }),
    });
    const cache = resolve(root, CACHE);
    const archives = directory(cache) ? readdirSync(cache).filter((name) => ARCHIVE.test(name)).length : 0;
    checks.push({
      id: 'cache',
      section: 'Installation',
      title: 'Cache',
      status: 'info',
      detail: `${archives} ${archives === 1 ? 'archive' : 'archives'} in ${CACHE}`,
      remedy: null,
      fix: null,
    });
  }
  // Spec §7. Host state is relative to a workspace and is read with the installed state, so it waits on both.
  if (!usable) checks.push(unchecked('host', 'Installation', 'Host', 'no workspace'));
  else if (pending) checks.push(unchecked('host', 'Installation', 'Host', 'installation recovery is required first'));
  else if (observed === undefined || typeof observed === 'string')
    checks.push(unchecked('host', 'Installation', 'Host', observed ?? 'the installed state was not read'));
  else {
    const read = catalogReader(verify);
    checks.push(
      payloadRow(request, pinned),
      catalogRow(request, pinned, read, observed, commandsFor(supplied)),
      ...hostTransactionRows(root),
      ...hostRows(root, observed, pinned, commandsFor(supplied), verify),
      ...joinRows(root, observed, read, commandsFor(supplied), doctorTrust(request, pinned)),
      ...movedRows(request, observed, commandsFor(supplied)),
    );
  }

  // Host plugin distribution spec §7.3 and §8.2: rows that exist with or without a workspace, and the briefing. One
  // report has one root. Without --root it was discovered upward from the cwd, which is how the §8.2 hook runs doctor.
  // A supplied --root is literal, as for every other verb: it is a workspace only when it holds .ia/src itself. When it
  // does not but lies inside a workspace, that workspace is only named (`enclosing`), never described or offered init.
  // Either way the workspace is read at its real path (`root`), as hand-off reads it (handoff.ts), so the cli-version
  // row names the copy hand-off runs even through a linked --root.
  const workspace = supplied === undefined ? usable : directory(resolve(supplied, '.ia/src'));
  const workspaceRoot = workspace ? root : undefined;
  const enclosing =
    supplied !== undefined && workspaceRoot === undefined && directory(supplied)
      ? discoverRoot(supplied, iaHomeOf(request.env, request.home))
      : undefined;
  const version = request.version ?? '0.0.0';
  const user = userRows({
    env: request.env,
    home: request.home ?? homedir(),
    packageRoot: request.packageRoot,
    version,
    directory: supplied ?? request.cwd,
    supplied,
    root: workspaceRoot,
    enclosing,
    now: request.now ?? new Date(),
    channel: request.channel,
    host: request.host !== undefined,
    committed: request.committed,
  });
  checks.push(...user.checks);
  // Extension rows follow the user rows; ids are an open set, but none replaces a row doctor already reports.
  checks.push(...extensionChecks(request.extensions ?? [], user.facts.home, new Set(checks.map((check) => check.id))));
  // One root rewrite for the remedy and its fix, so the console runs the command doctor prints.
  const roots = [root, supplied, request.root];
  for (let index = 0; index < checks.length; index += 1) {
    const check = checks[index]!;
    checks[index] = {
      ...check,
      detail: safeRootAdvice(check.detail, roots, request),
      remedy: check.remedy === null ? null : safeRootAdvice(check.remedy, roots, request),
      fix:
        check.fix === null || check.fix.program !== 'ia'
          ? check.fix
          : { ...check.fix, argv: safeRootArgv(check.fix.argv, roots) },
    };
  }
  const briefing =
    request.host === undefined
      ? undefined
      : briefingFor(
          request.host,
          checks,
          user,
          { root: workspaceRoot, supplied, enclosing: enclosing ?? null, advice: request },
          version,
        );
  return { checks, counts: count(checks), facts: user.facts, ...(briefing === undefined ? {} : { briefing }) };
}

/**
 * §8.2's host state from the rows already collected. `unknown` when the host set was not observed — an interrupted
 * installation, or installed state that could not be read — so the briefing never calls a host missing that doctor did
 * not look at. Stale covers the host row itself, a payload pinned outside the IA home (§3 names re-applying as its
 * remedy) and any failing projection row of a registered host, which `ia host <host> --apply` also repairs, except a
 * hook group deleted, changed or duplicated by hand: an apply refuses to put that back on its own, so `removeFirst`
 * tells the briefing to name the removal first, as that row's remedy does. A
 * projection `ia project` wrote without a registration is no registration to call stale: the host stays `absent`, and
 * its failing rows name their own repair, `ia project <host> --apply`.
 */
function hostState(
  host: string,
  checks: readonly Check[],
): {
  readonly status: BriefInput['hostStatus'];
  readonly detail: string | null;
  readonly recovery: string | null;
  readonly removeFirst?: boolean;
} {
  const pending = checks.find((check) => check.id === 'pending');
  const unobserved = checks.find((check) => check.id === 'host' && check.status === 'unknown');
  if (unobserved !== undefined || pending?.status === 'fail')
    return {
      status: 'unknown',
      detail: unobserved === undefined ? null : unobserved.detail.replace(/^Not checked; /, ''),
      recovery: pending?.status === 'fail' ? pending.remedy : null,
    };
  const hostCheck = checks.find((check) => check.id === `host-${host}`);
  const failing = checks.filter(
    (check) =>
      (check.id === `host-${host}` && check.status !== 'ok') ||
      check.id === `ia-home-moved-${host}` ||
      (hostCheck !== undefined && check.id.startsWith(`projection-${host}`) && check.status === 'fail'),
  );
  if (failing.length > 0)
    return {
      status: 'stale',
      detail: failing.map((check) => check.detail).join('; '),
      recovery: null,
      ...(failing.some((check) => check.id.startsWith(`projection-${host}-hook:`)) ? { removeFirst: true } : {}),
    };
  return { status: hostCheck === undefined ? 'absent' : 'registered', detail: null, recovery: null };
}

/** §8.2's input from the rows already collected: nothing is observed twice. */
function briefingFor(
  host: string,
  checks: readonly Check[],
  user: ReturnType<typeof userRows>,
  where: Pick<BriefInput, 'root' | 'supplied' | 'enclosing' | 'advice'>,
  version: string,
): ReturnType<typeof brief> {
  const state = hostState(host, checks);
  return brief({
    host,
    version,
    channel: user.facts.channel,
    plugin: user.facts.plugin,
    ...where,
    frameworkSource: user.facts.frameworkSource,
    decision: user.facts.decision,
    records: checks.find((check) => check.id === 'records' && check.status !== 'unknown')?.detail ?? null,
    hostStatus: state.status,
    hostDetail: state.detail,
    recovery: state.recovery,
    ...(state.removeFirst === true ? { removeFirst: true } : {}),
    // The cached update check and the refresh argv (host plugin distribution spec §11), both read without writing.
    updates: user.facts.updates,
    refresh: user.facts.refresh,
  });
}

/** §2.12: 0 when no check failed. `unknown` and `info` never decide the class; only `fail` does. */
export const doctorExit = (view: DoctorView): 0 | 1 => (view.counts.fail === 0 ? 0 : 1);

export function doctorEnvelope(view: DoctorView): unknown {
  return {
    version: 1,
    checks: view.checks.map((check) => ({
      id: check.id,
      title: check.title,
      status: check.status,
      detail: check.detail,
      remedy: check.remedy,
      fix: check.fix,
    })),
    counts: view.counts,
    ...(view.briefing === undefined ? {} : { session: view.briefing.session, nextActions: view.briefing.nextActions }),
  };
}

const SYMBOLS: Readonly<Record<CheckStatus, SymbolName>> = {
  ok: 'success',
  warn: 'warning',
  fail: 'error',
  unknown: 'unknown',
  info: 'info',
};
const plural = (value: number, one: string, many: string): string => `${value} ${value === 1 ? one : many}`;

export function renderDoctor(view: DoctorView, caps: Capabilities): string {
  const sections: readonly Section[] = ['Environment', 'Workspace', 'Installation'];
  const blocks = sections.map((section) => {
    const rows: readonly Field[] = view.checks
      .filter((check) => check.section === section)
      .map((check) => ({
        symbol: SYMBOLS[check.status],
        label: check.title,
        value: words(check.detail),
        // A remedy is a command, so it is one unbreakable token run and is never wrapped into an unrunnable line.
        ...(check.remedy === null ? {} : { action: [atom(check.remedy, 'cyan', 0)] }),
      }));
    return [sectionLabel(section, caps), ...fieldRows(rows, { depth: 1 }, caps)];
  });
  const counts = view.counts;
  const totals = `${counts.ok} ok, ${plural(counts.warn, 'warning', 'warnings')}, ${counts.unknown} not checked, ${plural(counts.info, 'note', 'notes')}, ${counts.fail} failed.`;
  return document([...blocks, entry([words(totals, 'dim')], { depth: 0 }, caps)], { leadingBlank: true });
}

/** The request `ia doctor` collects with, from what an invocation supplies; the console builds its own the same way. */
export function doctorRequest(input: {
  readonly cwd: string;
  readonly root?: string | undefined;
  readonly packageRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly version: string;
  readonly host?: string | undefined;
  readonly extensions?: readonly Extension[];
  readonly committed?: ((packageRoot: string) => boolean) | undefined;
}): DoctorRequest {
  return {
    cwd: input.cwd,
    root: input.root,
    packageRoot: input.packageRoot,
    runtime: { version: process.version, platform: process.platform, arch: process.arch },
    env: input.env,
    home: homedir(),
    version: input.version,
    host: input.host,
    extensions: input.extensions ?? [],
    committed: input.committed,
  };
}

export async function runDoctor(context: Context): Promise<Result> {
  const { host, args, caps, json } = context;
  const request = doctorRequest({
    cwd: host.cwd,
    root: args.value('root'),
    packageRoot: host.packageRoot,
    env: host.env,
    version: host.version,
    host: args.value('host'),
    extensions: context.extensions ?? [],
  });
  // A hook or a program asks with --json or --host, and must not look up names a repository chose.
  const lookups = !json && args.value('host') === undefined && host.env['IA_NO_UPDATE_CHECK'] !== '1';
  const view = collectDoctor({ ...request, ...(await judgedRegistries(request, host, lookups)) });
  const exitCode = doctorExit(view);
  return json
    ? { exitCode, stdout: JSON.stringify(doctorEnvelope(view)) + '\n', stderr: '' }
    : { exitCode, stdout: renderDoctor(view, caps), stderr: '' };
}

/**
 * `within`, except that a path doctor cannot examine (a link loop, no permission) is compared by spelling, so a diagnosis
 * never fails on its subject.
 */
function inside(parent: string, child: string): boolean {
  try {
    return within(parent, child);
  } catch {
    const path = relative(pathKey(resolve(parent)), pathKey(resolve(child)));
    return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
  }
}
