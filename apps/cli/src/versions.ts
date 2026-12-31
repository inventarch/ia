/**
 * Unified 5-layer version inspection and launching-CLI-owned workspace handoff trust (`ia versions`, `ia versions trust`).
 *
 * Strictly read-only observation in `collectVersionsView`: never spawns npm, claude, or network calls, and works safely
 * both inside and outside a workspace. Actions explicitly separate repo writes (`writesTo: ['repo']`), user/IA-home
 * writes (`writesTo: ['user']`), and machine writes (`writesTo: ['machine']`), never silently bundling user or machine
 * mutations into a repo-write recipe (Decision 3 / Stage B M4).
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { sameFile } from '@inventarch/db';
import { INSTALL_PATHS, languageFloor, usageOf } from '@inventarch/db/distribution';
import { DOOR_PACKAGE } from '@inventarch/distribution/bootstrap';
import type { BootstrapFormat, HostRow } from '@inventarch/distribution/hosts';
import { HOSTS } from '@inventarch/distribution/hosts';
import { assertIaHomeUsable, resolveIaHome } from '@inventarch/distribution/ia-home';
import { inspectMaterializedPlugin } from '@inventarch/distribution/plugin-home';
import { compareVersions, IA_CONFIG, readUpdateCheck } from '@inventarch/distribution/updates';
import { UsageError } from './args.js';
import { readBases, readCompatIndex } from './bundled-base.js';
import type { Channel } from './channel.js';
import { describeChannel, detectChannel, updateInstruction } from './channel.js';
import { findCommand, ownedOptions } from './commands.js';
import type { Step } from './console/offers.js';
import type { Context, Result } from './consumer.js';
import { confirm, discoverRoot, iaHomeOf, Refusal, requireRoot } from './consumer.js';
import { MINIMUM_NODE, SUPPORTED_MAJOR, SUPPORTED_TARGETS } from './doctor.js';
import { refreshCommand } from './doctor-user.js';
import type { WritesTo } from './fix.js';
import { displayFix, externalFix, iaFix } from './fix.js';
import type { FloorStatus } from './floor.js';
import { declaredRange as readDeclaredRange, floorStatus as evaluateFloorStatus } from './floor.js';
import { committed, HANDOFF_FROM } from './handoff.js';
import type { TrustedWorkspace, WorkspaceTrustState } from './handoff-trust.js';
import {
  evaluateWorkspaceTrust,
  findTrustedWorkspace,
  grantWorkspaceTrust,
  revokeWorkspaceTrust,
} from './handoff-trust.js';
import { homeSrcRemedy, hostHome, located } from './home-remedy.js';
import { resolveWorkspaceCli } from './local-cli.js';
import { readMarketplaceRecord } from './marketplace-record.js';
import type { PackageManager } from './package-manager.js';
import { detectPackageManager, installArgv, pinArgv, satisfies } from './package-manager.js';
import type { Env } from './program.js';
import { recordSources } from './record-sources.js';
import type { Capabilities, Field, SymbolName } from './render.js';
import {
  atom,
  commandFacts,
  document,
  entry,
  fieldRows,
  headerLine,
  quote,
  sectionLabel,
  terminalText,
  words,
} from './render.js';

export type VersionLayerId = 'global-cli' | 'workspace-cli' | 'language-base' | 'mcp-door' | 'plugins-node';
export type VersionLayerStatus = 'ok' | 'warn' | 'fail' | 'info' | 'unknown';

export type VersionActionKind =
  | 'global-cli-update'
  | 'workspace-cli-pin'
  | 'workspace-cli-upgrade'
  | 'workspace-cli-install'
  | 'workspace-cli-trust'
  | 'workspace-cli-revoke-trust'
  | 'restore-generation'
  | 'language-base-upgrade'
  | 'mcp-door-sync'
  | 'user-plugin-refresh'
  | 'check-updates';

export interface VersionAction {
  readonly id: string;
  readonly layer: VersionLayerId;
  readonly kind: VersionActionKind;
  readonly title: string;
  readonly explain: string;
  readonly recommended: boolean;
  readonly steps: readonly Step[];
  readonly writesTo: readonly WritesTo[];
  readonly changes: readonly string[];
}

export interface GlobalCliLayer {
  readonly status: VersionLayerStatus;
  readonly version: string;
  readonly channel: Channel['kind'];
  readonly channelDetail: string;
  readonly latest: string | null;
  readonly behind: boolean;
  readonly updateCommand: string | null;
  readonly summary: string;
}

export interface WorkspaceCliLayer {
  readonly status: VersionLayerStatus;
  readonly manifestPath: string | null;
  readonly declaredRange: string | null;
  readonly installedVersion: string | null;
  readonly installedPackageRoot: string | null;
  readonly manager: PackageManager | null;
  readonly managerConflict: readonly string[];
  readonly trustState: WorkspaceTrustState | 'no-workspace';
  readonly trustDetail: string;
  readonly trustedVersion: string | null;
  readonly latest: string | null;
  readonly generation: boolean;
  readonly summary: string;
}

export interface LanguageBaseLayer {
  readonly status: VersionLayerStatus;
  readonly lockedVersion: string | null;
  readonly declaredRange: string | null;
  readonly floorMinimum: string | null;
  readonly floorStatus: FloorStatus | 'unavailable';
  readonly newestCarried: string | null;
  readonly carriedCount: number;
  readonly canUpgrade: boolean;
  readonly summary: string;
}

export interface McpDoorPinRow {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly file: string;
  readonly pinnedVersion: string | null;
  readonly state: 'current' | 'drifted' | 'absent';
}

export interface McpDoorLayer {
  readonly status: VersionLayerStatus;
  readonly expectedVersion: string;
  readonly pins: readonly McpDoorPinRow[];
  readonly driftedCount: number;
  readonly summary: string;
}

export interface PluginsNodeLayer {
  readonly status: VersionLayerStatus;
  readonly claudePluginState: 'current' | 'outdated' | 'absent' | 'invalid' | 'unknown';
  readonly claudePluginDetail: string;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly targetSupported: boolean;
  readonly summary: string;
}

export interface VersionsView {
  readonly root: string | null;
  readonly home: string | null;
  readonly cliVersion: string;
  readonly layers: {
    readonly globalCli: GlobalCliLayer;
    readonly workspaceCli: WorkspaceCliLayer;
    readonly languageBase: LanguageBaseLayer;
    readonly mcpDoor: McpDoorLayer;
    readonly pluginsNode: PluginsNodeLayer;
  };
  readonly actions: readonly VersionAction[];
}

export interface CollectVersionsInput {
  readonly root: string | null;
  readonly env: Env;
  readonly home?: string | null;
  readonly packageRoot: string;
  readonly version: string;
  readonly runtime?: { readonly version: string; readonly platform: string; readonly arch: string };
  readonly committed?: (packageRoot: string) => boolean;
  readonly refreshNow?: readonly string[] | null;
  readonly channel?: Channel | undefined;
  readonly userHome?: string | undefined;
}

export interface RunVersionsOptions {
  readonly committed?: (packageRoot: string) => boolean;
}

const LANGUAGE_ID = 'inventarch/language';
const DOOR_VERSION_RE = /@inventarch\/mcp-door@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)/;

function safeReadUtf8(path: string, maxBytes = 1024 * 1024): string | null {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile() || stat.size > maxBytes) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function versionAtPackage(directory: string): string | null {
  const text = safeReadUtf8(join(directory, 'package.json'));
  if (text === null) return null;
  try {
    const version = (JSON.parse(text) as { readonly version?: unknown }).version;
    return typeof version === 'string' && version !== '' ? version : null;
  } catch {
    return null;
  }
}

function resolveRealDirectory(path: string | null): string | null {
  if (path === null) return null;
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) return null;
    return realpathSync(path);
  } catch {
    return null;
  }
}

const nodeVersionOrder = (value: string): readonly number[] =>
  (/^v?\d+\.\d+\.\d+/.exec(value)?.[0] ?? '0.0.0').replace(/^v/, '').split('.').map(Number);

const nodeAtLeast = (value: string, minimum: string): boolean => {
  const left = nodeVersionOrder(value);
  const right = nodeVersionOrder(minimum);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) > (right[index] ?? 0);
  }
  return true;
};

function readLockedLanguageVersion(root: string): string | null {
  const text = safeReadUtf8(join(root, INSTALL_PATHS.lock));
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { readonly packages?: unknown };
    if (!Array.isArray(parsed.packages)) return null;
    for (const item of parsed.packages) {
      if (item !== null && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        if (record['id'] === LANGUAGE_ID && typeof record['version'] === 'string' && record['version'] !== '') {
          return record['version'];
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readCarriedBasesInfo(packageRoot: string): {
  readonly newestCarried: string | null;
  readonly carriedCount: number;
} {
  try {
    const bases = readBases(packageRoot);
    if (bases.length === 0) return { newestCarried: null, carriedCount: 0 };
    const versions = bases.map((base) => base.pin.version).sort(compareVersions);
    return {
      newestCarried: versions.at(-1) ?? null,
      carriedCount: bases.length,
    };
  } catch {
    return { newestCarried: null, carriedCount: 0 };
  }
}

function inspectLanguageBase(
  realRoot: string | null,
  packageRoot: string,
): { readonly layer: LanguageBaseLayer; readonly action: VersionAction | null } {
  const { newestCarried, carriedCount } = readCarriedBasesInfo(packageRoot);
  if (realRoot === null) {
    return {
      layer: {
        status: 'info',
        lockedVersion: null,
        declaredRange: null,
        floorMinimum: null,
        floorStatus: 'unavailable',
        newestCarried,
        carriedCount,
        canUpgrade: false,
        summary:
          newestCarried === null
            ? 'no workspace'
            : `no workspace (${carriedCount} carried ${carriedCount === 1 ? 'base' : 'bases'}, newest ${newestCarried})`,
      },
      action: null,
    };
  }

  const lockedVersion = readLockedLanguageVersion(realRoot);
  let declaredRange: string | null = null;
  try {
    declaredRange = readDeclaredRange(realRoot, LANGUAGE_ID);
  } catch {
    declaredRange = null;
  }

  let floorMinimum: string | null = null;
  let floorStatus: FloorStatus | 'unavailable' = 'unavailable';
  if (existsSync(join(realRoot, '.ia/src'))) {
    try {
      const index = readCompatIndex(packageRoot);
      const computed = languageFloor(usageOf(recordSources(realRoot)), index);
      floorMinimum = computed.floor;
      floorStatus = evaluateFloorStatus(declaredRange, computed.floor).status;
    } catch {
      floorMinimum = null;
      floorStatus = 'unavailable';
    }
  }

  // compareVersions from @inventarch/distribution/updates is ascending: > 0 means newestCarried > lockedVersion.
  const canUpgrade =
    lockedVersion !== null && newestCarried !== null && compareVersions(newestCarried, lockedVersion) > 0;

  let status: VersionLayerStatus;
  if (floorStatus === 'no-floor' || floorStatus === 'range-too-low') {
    status = 'fail';
  } else if (canUpgrade || floorStatus === 'range-too-high') {
    status = 'warn';
  } else if (lockedVersion === null && floorStatus === 'unavailable') {
    status = 'unknown';
  } else if (lockedVersion === null) {
    status = 'info';
  } else {
    status = 'ok';
  }

  let summary: string;
  if (floorStatus === 'no-floor') {
    summary = `no language base reads these records (locked ${lockedVersion ?? 'none'})`;
  } else if (floorStatus === 'range-too-low') {
    summary = `declared ${declaredRange ?? 'none'} below floor ${floorMinimum ?? 'unknown'} (locked ${lockedVersion ?? 'none'})`;
  } else if (canUpgrade && newestCarried !== null) {
    summary = `locked ${lockedVersion} -> ${newestCarried} carried${floorMinimum === null ? '' : ` (floor ${floorMinimum})`}`;
  } else if (floorStatus === 'range-too-high') {
    summary = `locked ${lockedVersion ?? 'none'}; declared ${declaredRange ?? 'none'} above floor ${floorMinimum ?? 'unknown'}`;
  } else if (lockedVersion !== null) {
    summary = `locked ${lockedVersion}${floorMinimum === null ? '' : ` (floor ${floorMinimum})`}`;
  } else if (floorMinimum !== null) {
    summary = `not locked (floor ${floorMinimum}${newestCarried === null ? '' : `, newest carried ${newestCarried}`})`;
  } else {
    summary = 'language base status unavailable';
  }

  let action: VersionAction | null = null;
  if (canUpgrade && newestCarried !== null) {
    const updateFix = iaFix(['update', LANGUAGE_ID], 'repo').fix;
    if (updateFix !== null) {
      action = {
        id: 'language-base-upgrade',
        layer: 'language-base',
        kind: 'language-base-upgrade',
        title: `Upgrade ${LANGUAGE_ID} to ${newestCarried}`,
        explain: `Workspace locks ${LANGUAGE_ID} ${lockedVersion}; CLI carries ${newestCarried}. Previews before applying.`,
        recommended: true,
        steps: [updateFix],
        writesTo: ['repo'],
        changes: ['this repo (.ia/)'],
      };
    }
  }

  return {
    layer: {
      status,
      lockedVersion,
      declaredRange,
      floorMinimum,
      floorStatus,
      newestCarried,
      carriedCount,
      canUpgrade,
      summary,
    },
    action,
  };
}

function detectDoorVersionFromFile(root: string, file: string, format: BootstrapFormat): string | null {
  const text = safeReadUtf8(resolve(root, file));
  if (text === null) return null;
  if (format !== 'toml') {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const container = format === 'vscode-json' ? 'servers' : 'mcpServers';
      const servers = parsed[container];
      if (servers !== null && typeof servers === 'object' && !Array.isArray(servers)) {
        const ia = (servers as Record<string, unknown>)['ia'] as { readonly args?: unknown } | undefined;
        if (ia !== undefined && Array.isArray(ia.args)) {
          for (const arg of ia.args) {
            if (typeof arg === 'string' && arg.startsWith(`${DOOR_PACKAGE}@`)) {
              const version = arg.slice(`${DOOR_PACKAGE}@`.length);
              if (version !== '') return version;
            }
          }
        }
      }
      return null;
    } catch {
      // Malformed JSON falls back to raw-text scan so a drifted pin still surfaces.
    }
  }
  const match = DOOR_VERSION_RE.exec(text);
  return match?.[1] ?? null;
}

function inspectMcpDoor(
  realRoot: string | null,
  expectedVersion: string,
): { readonly layer: McpDoorLayer; readonly actions: readonly VersionAction[] } {
  if (realRoot === null) {
    return {
      layer: {
        status: 'info',
        expectedVersion,
        pins: [],
        driftedCount: 0,
        summary: 'no workspace',
      },
      actions: [],
    };
  }

  const pins: McpDoorPinRow[] = [];
  const driftedHosts = new Map<string, { readonly row: HostRow; readonly versions: Set<string> }>();

  for (const row of HOSTS) {
    if (row.bootstrap === undefined) continue;
    for (const mcp of row.bootstrap.mcp) {
      const pinnedVersion = detectDoorVersionFromFile(realRoot, mcp.file, mcp.format);
      const state: McpDoorPinRow['state'] =
        pinnedVersion === null ? 'absent' : pinnedVersion === expectedVersion ? 'current' : 'drifted';
      pins.push({
        hostId: row.id,
        hostLabel: row.label,
        file: mcp.file,
        pinnedVersion,
        state,
      });
      if (state === 'drifted' && pinnedVersion !== null) {
        let entryRecord = driftedHosts.get(row.id);
        if (entryRecord === undefined) {
          entryRecord = { row, versions: new Set() };
          driftedHosts.set(row.id, entryRecord);
        }
        entryRecord.versions.add(pinnedVersion);
      }
    }
  }

  const driftedCount = pins.filter((pin) => pin.state === 'drifted').length;
  const currentCount = pins.filter((pin) => pin.state === 'current').length;
  const configuredCount = currentCount + driftedCount;

  const status: VersionLayerStatus = driftedCount > 0 ? 'warn' : currentCount > 0 ? 'ok' : 'info';
  const summary =
    driftedCount > 0
      ? `${driftedCount} of ${configuredCount} pinned host ${configuredCount === 1 ? 'config' : 'configs'} drifted (expected ${expectedVersion})`
      : currentCount > 0
        ? `${currentCount} pinned host ${currentCount === 1 ? 'config' : 'configs'} current (${expectedVersion})`
        : 'no committed MCP door pins';

  const actions: VersionAction[] = [];
  for (const [hostId, { row, versions }] of driftedHosts) {
    const syncFix = iaFix(['host', hostId, '--commit'], 'repo').fix;
    if (syncFix === null || row.bootstrap === undefined) continue;
    const pinnedList = [...versions].sort().join(', ');
    actions.push({
      id: `mcp-door-sync:${hostId}`,
      layer: 'mcp-door',
      kind: 'mcp-door-sync',
      title: `Sync ${row.label} MCP door to ${expectedVersion}`,
      explain: `Committed ${row.label} MCP config pins ${DOOR_PACKAGE}@${pinnedList}; sync to ${expectedVersion}. Previews before applying.`,
      recommended: true,
      steps: [syncFix],
      writesTo: ['repo'],
      changes: [...row.bootstrap.instructions, ...row.bootstrap.mcp.map((item) => item.file)],
    });
  }

  return {
    layer: {
      status,
      expectedVersion,
      pins,
      driftedCount,
      summary,
    },
    actions,
  };
}

function inspectPluginsNode(
  home: string | null,
  userVersion: string,
  runtime: { readonly version: string; readonly platform: string; readonly arch: string },
): { readonly layer: PluginsNodeLayer; readonly actions: readonly VersionAction[] } {
  let claudePluginState: PluginsNodeLayer['claudePluginState'];
  let claudePluginDetail: string;

  if (home === null) {
    claudePluginState = 'unknown';
    claudePluginDetail = 'Not checked; the IA home could not be resolved.';
  } else {
    const materialized = inspectMaterializedPlugin(home);
    const recorded = materialized.state === 'absent' ? readMarketplaceRecord(home) : { state: 'absent' as const };
    if (materialized.state === 'ok') {
      if (materialized.cli === userVersion) {
        claudePluginState = 'current';
        claudePluginDetail = `${materialized.version}, rendered by ia ${materialized.cli} (local)`;
      } else {
        claudePluginState = 'outdated';
        claudePluginDetail = `${materialized.version}, rendered by ia ${materialized.cli}; running ia ${userVersion}`;
      }
    } else if (materialized.state === 'invalid') {
      claudePluginState = 'invalid';
      claudePluginDetail = `Local plugin cannot be read (${materialized.reason})`;
    } else if (recorded.state === 'present') {
      if (recorded.cli === userVersion) {
        claudePluginState = 'current';
        claudePluginDetail = `${recorded.plugin} from ${recorded.marketplace}, installed by ia ${recorded.cli}`;
      } else {
        claudePluginState = 'outdated';
        claudePluginDetail = `${recorded.plugin} from ${recorded.marketplace}, installed by ia ${recorded.cli}; running ia ${userVersion}`;
      }
    } else if (recorded.state === 'invalid') {
      claudePluginState = 'invalid';
      claudePluginDetail = `Marketplace install record cannot be read (${recorded.reason})`;
    } else {
      claudePluginState = 'absent';
      claudePluginDetail = 'Not installed';
    }
  }

  const major = nodeVersionOrder(runtime.version)[0] ?? 0;
  const nodeMajorOk = major >= SUPPORTED_MAJOR;
  const targetSupported =
    SUPPORTED_TARGETS.some((target) => target.platform === runtime.platform && target.arch === runtime.arch) &&
    major === SUPPORTED_MAJOR &&
    nodeAtLeast(runtime.version, MINIMUM_NODE);

  let status: VersionLayerStatus;
  if (!nodeMajorOk) {
    status = 'fail';
  } else if (claudePluginState === 'outdated' || claudePluginState === 'invalid' || !targetSupported) {
    status = 'warn';
  } else if (claudePluginState === 'unknown') {
    status = 'unknown';
  } else {
    status = 'ok';
  }

  const nodeDesc = targetSupported
    ? 'supported target'
    : !nodeMajorOk
      ? `requires Node ${SUPPORTED_MAJOR}+`
      : 'outside declared target';
  const summary = `Node ${runtime.version} (${runtime.platform} ${runtime.arch}, ${nodeDesc}); Claude plugin ${claudePluginState}`;

  const actions: VersionAction[] = [];
  if (
    home !== null &&
    (claudePluginState === 'outdated' || claudePluginState === 'invalid' || claudePluginState === 'absent')
  ) {
    const refreshFix = iaFix(['host', 'claude', '--user', '--apply'], 'user').fix;
    if (refreshFix !== null) {
      const installing = claudePluginState === 'absent';
      actions.push({
        id: 'user-plugin-refresh',
        layer: 'plugins-node',
        kind: 'user-plugin-refresh',
        title: installing ? 'Install Claude user plugin' : 'Refresh Claude plugin',
        explain: installing
          ? 'Installs the user-level InventArch Claude plugin from inventarch/marketplace. Previews before applying.'
          : 'Refreshes the user-level InventArch Claude plugin to match this CLI version. Previews before applying.',
        recommended: !installing,
        steps: [refreshFix],
        writesTo: ['user'],
        changes: ['~/.claude plugin', 'your IA home'],
      });
    }
  }

  return {
    layer: {
      status,
      claudePluginState,
      claudePluginDetail,
      nodeVersion: runtime.version,
      platform: runtime.platform,
      arch: runtime.arch,
      targetSupported,
      summary,
    },
    actions,
  };
}

/**
 * Collects a strictly read-only 5-layer versions view for `ia versions` and the console Versions tab.
 * Never spawns npm, claude, or network calls; safe both inside and outside a workspace.
 */
export function collectVersionsView(input: CollectVersionsInput): VersionsView {
  const userHome = input.userHome ?? homedir();
  let home: string | null;
  if (input.home !== undefined) {
    home = input.home;
  } else {
    try {
      home = resolveIaHome(input.env, userHome).home;
    } catch {
      home = null;
    }
  }

  const realRoot = resolveRealDirectory(input.root);
  const runtime = input.runtime ?? {
    version: process.version,
    platform: process.platform,
    arch: process.arch,
  };

  // Layer 1: Global / launching CLI & update cache
  const channel = input.channel ?? detectChannel(input.packageRoot);
  const channelDetail = describeChannel(channel);
  const from = input.env[HANDOFF_FROM] ?? '';
  const handingVersion = from === '' ? null : versionAtPackage(from);
  const userVersion = handingVersion ?? input.version;
  const updateChannel = handingVersion === null ? channel : detectChannel(from);

  const stored = home === null ? null : readUpdateCheck(home);
  const cached =
    stored !== null && stored.cli.channel === updateChannel.kind && stored.cli.current === userVersion ? stored : null;
  const latest = cached?.cli.latest ?? null;
  const behindVersion = latest !== null && compareVersions(latest, userVersion) > 0;
  const behindCommits = (cached?.cli.behind ?? 0) > 0;
  const behind = behindVersion || behindCommits;
  const updateCommand = behind ? updateInstruction(updateChannel) : null;

  const globalStatus: VersionLayerStatus = channel.kind === 'unknown' || behind ? 'warn' : 'ok';
  const globalSummary =
    behindVersion && latest !== null
      ? `${userVersion} -> ${latest} available (${channel.kind})`
      : behindCommits
        ? `${userVersion}, ${cached!.cli.behind} commits behind (${channel.kind})`
        : channel.kind === 'unknown'
          ? `${userVersion} (unknown install channel)`
          : latest !== null
            ? `${userVersion} (up to date, ${channel.kind})`
            : `${userVersion} (${channel.kind})`;

  const globalCli: GlobalCliLayer = {
    status: globalStatus,
    version: input.version,
    channel: channel.kind,
    channelDetail,
    latest,
    behind,
    updateCommand,
    summary: globalSummary,
  };

  const actions: VersionAction[] = [];

  // Layer 2: Workspace CLI & handoff trust
  let workspaceCli: WorkspaceCliLayer;
  let workspaceSameAsRunning = false;

  if (realRoot === null) {
    workspaceCli = {
      status: 'info',
      manifestPath: null,
      declaredRange: null,
      installedVersion: null,
      installedPackageRoot: null,
      manager: null,
      managerConflict: [],
      trustState: 'no-workspace',
      trustDetail: 'No workspace open.',
      trustedVersion: null,
      latest,
      generation: false,
      summary: 'no workspace',
    };
  } else {
    const resolved = resolveWorkspaceCli(realRoot);
    const { dependency, owner, local } = resolved;
    const { manager, conflict: managerConflict } = detectPackageManager(owner);
    const trust = evaluateWorkspaceTrust({
      root: realRoot,
      running: input.packageRoot,
      env: input.env,
      iaHome: home,
      ...(input.committed === undefined ? {} : { committed: input.committed }),
    });
    const manifestPath = dependency?.manifest ?? null;
    const declaredRange = dependency?.range ?? null;
    const installedVersion = local?.version ?? null;
    const installedPackageRoot = local?.packageRoot ?? null;
    const trustedVersion = trust.trustedEntry?.version ?? null;
    const generation = existsSync(join(realRoot, INSTALL_PATHS.active));
    const rangeSatisfied =
      declaredRange !== null && installedVersion !== null ? satisfies(installedVersion, declaredRange) : null;
    const upgradeTarget =
      latest !== null && installedVersion !== null && compareVersions(latest, installedVersion) > 0 ? latest : null;
    workspaceSameAsRunning = local !== null && sameFile(local.packageRoot, input.packageRoot);

    let wsStatus: VersionLayerStatus;
    if (trust.state === 'blocked-committed') {
      wsStatus = 'fail';
    } else if (
      trust.state === 'not-installed' ||
      rangeSatisfied === false ||
      trust.state === 'trust-expired' ||
      trust.state === 'untrusted' ||
      managerConflict.length > 0 ||
      upgradeTarget !== null
    ) {
      wsStatus = 'warn';
    } else if (trust.state === 'unpinned' || trust.state === 'disabled-by-env') {
      wsStatus = 'info';
    } else {
      wsStatus = 'ok';
    }

    let wsSummary: string;
    if (trust.state === 'unpinned') {
      wsSummary = 'not pinned in package.json';
    } else if (trust.state === 'not-installed') {
      wsSummary = `declared ${declaredRange}, not installed`;
    } else if (rangeSatisfied === false) {
      wsSummary = `installed ${installedVersion} does not satisfy ${declaredRange}`;
    } else if (trust.state === 'blocked-committed') {
      wsSummary = `installed ${installedVersion} (declared ${declaredRange}; blocked: git-tracked)`;
    } else if (trust.state === 'trust-expired') {
      wsSummary = `installed ${installedVersion} (declared ${declaredRange}; trusted ${trustedVersion ?? 'other'} expired)`;
    } else if (trust.state === 'untrusted') {
      wsSummary = `installed ${installedVersion} (declared ${declaredRange}; untrusted)`;
    } else if (trust.state === 'disabled-by-env') {
      wsSummary = `installed ${installedVersion} (declared ${declaredRange}; IA_NO_HANDOFF=1)`;
    } else {
      const trustLabel =
        trust.state === 'same-as-running'
          ? 'active copy'
          : trust.state === 'trusted-in-home'
            ? 'trusted'
            : 'IA_ALLOW_HANDOFF=1';
      wsSummary = `installed ${installedVersion} (declared ${declaredRange}; ${trustLabel})${
        upgradeTarget === null ? '' : `; ${upgradeTarget} available`
      }`;
    }

    workspaceCli = {
      status: wsStatus,
      manifestPath,
      declaredRange,
      installedVersion,
      installedPackageRoot,
      manager,
      managerConflict,
      trustState: trust.state,
      trustDetail: trust.detail,
      trustedVersion,
      latest,
      generation,
      summary: wsSummary,
    };

    // Repo-scoped workspace CLI actions (strictly separate from user/machine steps!)
    if (declaredRange === null && manager !== null && managerConflict.length === 0) {
      const pinFix = externalFix(pinArgv(manager, input.version, realRoot, realRoot), 'repo').fix;
      actions.push({
        id: 'workspace-cli-pin',
        layer: 'workspace-cli',
        kind: 'workspace-cli-pin',
        title: `Pin workspace CLI to ${input.version}`,
        explain: `Adds @inventarch/cli@${input.version} to package.json using ${manager}. Requires confirmation.`,
        recommended: false,
        steps: [pinFix],
        writesTo: ['repo'],
        changes: ['this repo (package.json, lockfile)'],
      });
    }

    if (
      declaredRange !== null &&
      (installedVersion === null || rangeSatisfied === false) &&
      manager !== null &&
      managerConflict.length === 0
    ) {
      const installFix = externalFix(installArgv(manager, owner, realRoot), 'repo').fix;
      actions.push({
        id: 'workspace-cli-install',
        layer: 'workspace-cli',
        kind: 'workspace-cli-install',
        title: 'Install workspace CLI dependencies',
        explain:
          installedVersion === null
            ? `Installs @inventarch/cli (${declaredRange}) in this workspace using ${manager}. Requires confirmation.`
            : `Reinstalls workspace dependencies so installed ${installedVersion} satisfies ${declaredRange}. Requires confirmation.`,
        recommended: true,
        steps: [installFix],
        writesTo: ['repo'],
        changes: ['this repo (node_modules)'],
      });
    }

    if (
      declaredRange !== null &&
      installedVersion !== null &&
      manifestPath !== null &&
      upgradeTarget !== null &&
      manager !== null &&
      managerConflict.length === 0
    ) {
      const pinStep: Step = externalFix(pinArgv(manager, upgradeTarget, dirname(manifestPath), realRoot), 'repo').fix;
      const steps: Step[] = [pinStep];
      const restoreFix = generation ? iaFix(['restore', '--apply'], 'repo').fix : null;
      if (restoreFix !== null) {
        steps.push({ ...restoreFix, requires: 'repo-copy' });
      }
      actions.push({
        id: 'workspace-cli-upgrade',
        layer: 'workspace-cli',
        kind: 'workspace-cli-upgrade',
        title: `Upgrade workspace CLI to ${upgradeTarget}`,
        explain: generation
          ? `Updates @inventarch/cli from ${installedVersion} to ${upgradeTarget} via ${manager}, then restores the locked generation with the workspace copy (stops for trust renewal if needed).`
          : `Updates @inventarch/cli from ${installedVersion} to ${upgradeTarget} via ${manager}. Requires confirmation.`,
        recommended: trust.state !== 'blocked-committed',
        steps,
        writesTo: ['repo'],
        changes: generation
          ? ['this repo (package.json, lockfile)', 'this repo (.ia/)']
          : ['this repo (package.json, lockfile)'],
      });
    }

    if (generation) {
      const restoreFix = iaFix(['restore', '--apply'], 'repo').fix;
      if (restoreFix !== null) {
        actions.push({
          id: 'restore-generation',
          layer: 'workspace-cli',
          kind: 'restore-generation',
          title: 'Restore locked generation',
          explain:
            'Reinstalls the workspace locked distribution generation using the workspace CLI copy. Requires confirmation.',
          recommended: false,
          steps: [{ ...restoreFix, requires: 'repo-copy' }],
          writesTo: ['repo'],
          changes: ['this repo (.ia/)'],
        });
      }
    }

    // User-scoped (IA home) workspace trust actions — strictly separate from repo actions!
    if ((trust.state === 'untrusted' || trust.state === 'trust-expired') && installedVersion !== null) {
      const trustFix = iaFix(['versions', 'trust', '--apply'], 'user').fix;
      if (trustFix !== null) {
        actions.push({
          id: 'workspace-cli-trust',
          layer: 'workspace-cli',
          kind: 'workspace-cli-trust',
          title: `Trust workspace CLI (${installedVersion})`,
          explain:
            trust.state === 'trust-expired'
              ? `Reauthorizes @inventarch/cli ${installedVersion} for handoff in your IA home config.json (previous trust for ${trustedVersion ?? 'another copy'} expired). Previews before applying.`
              : `Authorizes @inventarch/cli ${installedVersion} for handoff in your IA home config.json. Previews before applying.`,
          recommended: true,
          steps: [trustFix],
          writesTo: ['user'],
          changes: ['your IA home (config.json)'],
        });
      }
    }

    if (trust.state === 'trusted-in-home' || trust.state === 'trust-expired' || trustedVersion !== null) {
      const revokeFix = iaFix(['versions', 'trust', '--remove', '--apply'], 'user').fix;
      if (revokeFix !== null) {
        actions.push({
          id: 'workspace-cli-revoke-trust',
          layer: 'workspace-cli',
          kind: 'workspace-cli-revoke-trust',
          title: 'Revoke workspace CLI trust',
          explain:
            'Removes this workspace from trustedWorkspaces in your IA home config.json so commands stay on the launching CLI. Previews before applying.',
          recommended: false,
          steps: [revokeFix],
          writesTo: ['user'],
          changes: ['your IA home (config.json)'],
        });
      }
    }
  }

  // Machine-scoped global CLI update action (strictly separate from repo & user actions!)
  if (channel.kind === 'npm' && behindVersion && latest !== null && !workspaceSameAsRunning) {
    const updateGlobalFix = externalFix(['npm', 'install', '--global', `${channel.name}@${latest}`], 'machine').fix;
    actions.unshift({
      id: 'global-cli-update',
      layer: 'global-cli',
      kind: 'global-cli-update',
      title: `Update global CLI to ${latest}`,
      explain: `Runs npm to update global ${channel.name} from ${userVersion} to ${latest} on this machine. Requires confirmation.`,
      recommended: true,
      steps: [updateGlobalFix],
      writesTo: ['machine'],
      changes: ['this machine (global npm package)'],
    });
  }

  // User-scoped update check refresh action
  const unusableHome = home !== null && existsSync(join(home, 'src'));
  const resolvedRefreshNow =
    input.refreshNow !== undefined
      ? input.refreshNow
      : input.env['IA_NO_UPDATE_CHECK'] === '1'
        ? null
        : refreshCommand(
            {
              home,
              unusable: unusableHome,
              channel: updateChannel,
              current: userVersion,
              root: realRoot ?? undefined,
            },
            { force: realRoot !== null },
          );

  if (resolvedRefreshNow !== null && resolvedRefreshNow.length > 0) {
    actions.push({
      id: 'check-updates',
      layer: 'global-cli',
      kind: 'check-updates',
      title: 'Check for updates now',
      explain:
        'Asks the update source for the newest ia and installed kits immediately, writing only to the IA home update cache.',
      recommended: false,
      steps: [{ program: 'external', argv: [...resolvedRefreshNow], flow: 'immediate', writesTo: 'user' }],
      writesTo: ['user'],
      changes: ['your IA home (update cache)'],
    });
  }

  // Layer 3: Language Base
  const languageBaseResult = inspectLanguageBase(realRoot, input.packageRoot);
  if (languageBaseResult.action !== null) {
    actions.push(languageBaseResult.action);
  }

  // Layer 4: Committed MCP Door Pins
  const mcpDoorResult = inspectMcpDoor(realRoot, input.version);
  actions.push(...mcpDoorResult.actions);

  // Layer 5: Plugins & Node
  const pluginsNodeResult = inspectPluginsNode(home, userVersion, runtime);
  actions.push(...pluginsNodeResult.actions);

  return {
    root: realRoot,
    home,
    cliVersion: input.version,
    layers: {
      globalCli,
      workspaceCli,
      languageBase: languageBaseResult.layer,
      mcpDoor: mcpDoorResult.layer,
      pluginsNode: pluginsNodeResult.layer,
    },
    actions,
  };
}

/** Machine-readable `--json` envelope for `ia versions`. */
export function versionsEnvelope(view: VersionsView): {
  readonly version: 1;
  readonly command: 'versions';
  readonly root: string | null;
  readonly home: string | null;
  readonly cliVersion: string;
  readonly layers: VersionsView['layers'];
  readonly actions: readonly VersionAction[];
} {
  return {
    version: 1,
    command: 'versions',
    root: view.root,
    home: view.home,
    cliVersion: view.cliVersion,
    layers: view.layers,
    actions: view.actions,
  };
}

function layerSymbol(status: VersionLayerStatus): SymbolName {
  switch (status) {
    case 'ok':
      return 'success';
    case 'warn':
      return 'warning';
    case 'fail':
      return 'error';
    case 'info':
      return 'info';
    case 'unknown':
      return 'unknown';
  }
}

function pinSymbol(state: McpDoorPinRow['state']): SymbolName {
  switch (state) {
    case 'current':
      return 'success';
    case 'drifted':
      return 'warning';
    case 'absent':
      return 'unreported';
  }
}

/** Renders the 5-layer versions report for human terminal output, honoring `NO_COLOR` and `--ascii`. */
export function renderVersionsView(view: VersionsView, caps: Capabilities): string {
  const { globalCli, workspaceCli, languageBase, mcpDoor, pluginsNode } = view.layers;

  const header: readonly string[] = [
    ...headerLine('Versions', `cli ${terminalText(view.cliVersion)}`, [], caps),
    ...headerLine('Root', view.root === null ? '(no workspace)' : terminalText(view.root), [], caps),
    ...headerLine('Home', view.home === null ? '(unresolved)' : terminalText(view.home), [], caps),
  ];

  // Layer 1: Global CLI
  const globalFields: Field[] = [
    { symbol: layerSymbol(globalCli.status), label: 'status', value: words(terminalText(globalCli.summary)) },
    { label: 'channel', value: words(terminalText(globalCli.channelDetail)) },
    { label: 'latest', value: words(globalCli.latest === null ? 'not checked' : terminalText(globalCli.latest)) },
    ...(globalCli.updateCommand === null
      ? []
      : [{ label: 'update', value: [atom(terminalText(globalCli.updateCommand), 'cyan', 0)] }]),
  ];

  // Layer 2: Workspace CLI
  const workspaceFields: Field[] = [
    { symbol: layerSymbol(workspaceCli.status), label: 'status', value: words(terminalText(workspaceCli.summary)) },
    ...(workspaceCli.trustState === 'no-workspace'
      ? []
      : [
          {
            label: 'declared',
            value: words(
              workspaceCli.declaredRange === null
                ? 'not pinned'
                : terminalText(
                    workspaceCli.manifestPath === null
                      ? workspaceCli.declaredRange
                      : `${workspaceCli.declaredRange} (${workspaceCli.manifestPath})`,
                  ),
            ),
          },
          {
            label: 'installed',
            value: words(
              workspaceCli.installedVersion === null
                ? 'not installed'
                : terminalText(
                    workspaceCli.installedPackageRoot === null
                      ? workspaceCli.installedVersion
                      : `${workspaceCli.installedVersion} (${workspaceCli.installedPackageRoot})`,
                  ),
            ),
          },
          {
            label: 'manager',
            value: words(
              workspaceCli.manager !== null
                ? workspaceCli.manager
                : workspaceCli.managerConflict.length > 0
                  ? `conflict (${workspaceCli.managerConflict.join(', ')})`
                  : 'none detected',
            ),
          },
          {
            label: 'trust',
            value: words(
              terminalText(
                workspaceCli.trustedVersion === null
                  ? workspaceCli.trustState
                  : `${workspaceCli.trustState} (trusted ${workspaceCli.trustedVersion})`,
              ),
            ),
            note: words(terminalText(workspaceCli.trustDetail), 'dim'),
          },
          { label: 'generation', value: words(workspaceCli.generation ? 'installed' : 'none') },
        ]),
  ];

  // Layer 3: Language Base
  const languageFields: Field[] = [
    { symbol: layerSymbol(languageBase.status), label: 'status', value: words(terminalText(languageBase.summary)) },
    {
      label: 'locked',
      value: words(languageBase.lockedVersion === null ? 'none' : terminalText(languageBase.lockedVersion)),
    },
    {
      label: 'declared',
      value: words(languageBase.declaredRange === null ? 'none' : terminalText(languageBase.declaredRange)),
    },
    {
      label: 'floor',
      value: words(
        languageBase.floorMinimum === null
          ? languageBase.floorStatus
          : `${terminalText(languageBase.floorMinimum)} (${languageBase.floorStatus})`,
      ),
    },
    {
      label: 'carried',
      value: words(
        languageBase.newestCarried === null
          ? 'none'
          : `${languageBase.carriedCount} ${languageBase.carriedCount === 1 ? 'base' : 'bases'}, newest ${terminalText(languageBase.newestCarried)}`,
      ),
    },
  ];

  // Layer 4: MCP Door Pins
  const mcpFields: Field[] = [
    { symbol: layerSymbol(mcpDoor.status), label: 'status', value: words(terminalText(mcpDoor.summary)) },
    { label: 'expected', value: [atom(`${DOOR_PACKAGE}@${terminalText(mcpDoor.expectedVersion)}`, null, 0)] },
    ...mcpDoor.pins.map(
      (pin): Field => ({
        symbol: pinSymbol(pin.state),
        label: `${pin.hostId}`,
        value: words(
          terminalText(
            pin.pinnedVersion === null
              ? `${pin.state} (${pin.file})`
              : `${pin.state}: ${DOOR_PACKAGE}@${pin.pinnedVersion} (${pin.file})`,
          ),
        ),
      }),
    ),
  ];

  // Layer 5: Plugins & Node
  const pluginsFields: Field[] = [
    { symbol: layerSymbol(pluginsNode.status), label: 'status', value: words(terminalText(pluginsNode.summary)) },
    {
      label: 'claude',
      value: words(terminalText(`${pluginsNode.claudePluginState}: ${pluginsNode.claudePluginDetail}`)),
    },
    {
      label: 'node',
      value: words(
        terminalText(
          `${pluginsNode.nodeVersion} on ${pluginsNode.platform} ${pluginsNode.arch} (${pluginsNode.targetSupported ? 'matches declared target' : 'outside declared target'})`,
        ),
      ),
    },
  ];

  const blocks: (readonly string[])[] = [
    header,
    [sectionLabel('Global CLI', caps), ...fieldRows(globalFields, { depth: 1 }, caps)],
    [sectionLabel('Workspace CLI', caps), ...fieldRows(workspaceFields, { depth: 1 }, caps)],
    [sectionLabel('Language Base', caps), ...fieldRows(languageFields, { depth: 1 }, caps)],
    [sectionLabel('MCP Door Pins', caps), ...fieldRows(mcpFields, { depth: 1 }, caps)],
    [sectionLabel('Plugins & Node', caps), ...fieldRows(pluginsFields, { depth: 1 }, caps)],
  ];

  if (view.actions.length > 0) {
    const actionRows: string[] = [sectionLabel('Actions', caps)];
    for (const action of view.actions) {
      const scope = `[${action.writesTo.join(',')}]`;
      const recommendedTag = action.recommended ? ' (recommended)' : '';
      const commands = action.steps.map((step) => displayFix(step)).join(' ; ');
      actionRows.push(
        ...entry(
          [
            [
              atom(scope, action.writesTo.includes('machine') ? 'yellow' : 'dim', 0),
              ...words(`${terminalText(action.title)}${recommendedTag}`),
            ],
            [atom(terminalText(commands), 'cyan', 0)],
          ],
          { depth: 1, symbol: action.recommended ? 'step' : 'info' },
          caps,
        ),
      );
    }
    blocks.push(actionRows);
  }

  return document(blocks, { leadingBlank: true });
}

function optionalVersionsRoot(context: Context): string | null {
  if (context.args.value('root') !== undefined) return requireRoot(context);
  const found = discoverRoot(context.host.cwd, iaHomeOf(context.host.env));
  return found === undefined ? null : realpathSync(found);
}

interface TrustRenderData {
  readonly remove: boolean;
  readonly apply: boolean;
  readonly applied: boolean;
  readonly root: string;
  readonly home: string;
  readonly configPath: string;
  readonly declaredRange?: string | null;
  readonly installedVersion?: string | null;
  readonly packageRoot?: string | null;
  readonly entry?: TrustedWorkspace | null;
  readonly previous?: TrustedWorkspace | null;
  readonly existing?: TrustedWorkspace | null;
  readonly removed?: TrustedWorkspace | null;
}

function renderTrustSummary(data: TrustRenderData, caps: Capabilities): string {
  const fields: Field[] = [
    { label: 'workspace', value: [atom(terminalText(data.root), null, 0)] },
    { label: 'config', value: [atom(terminalText(data.configPath), null, 0)] },
  ];
  if (data.remove) {
    const target = data.removed ?? data.existing ?? null;
    fields.push({
      label: 'trusted',
      value: words(
        target === null
          ? 'none recorded for this workspace'
          : terminalText(`@inventarch/cli ${target.version} (${target.packageRoot})`),
      ),
    });
  } else {
    fields.push(
      { label: 'declared', value: words(terminalText(data.declaredRange ?? 'none')) },
      { label: 'installed', value: words(terminalText(data.installedVersion ?? 'none')) },
      { label: 'package', value: [atom(terminalText(data.packageRoot ?? 'none'), null, 0)] },
    );
    if (data.previous !== null && data.previous !== undefined) {
      fields.push({
        label: 'previous',
        value: words(terminalText(`@inventarch/cli ${data.previous.version} (${data.previous.packageRoot})`)),
      });
    }
  }
  return document(
    [
      [
        sectionLabel(data.remove ? 'Revoke workspace CLI handoff trust' : 'Grant workspace CLI handoff trust', caps),
        ...fieldRows(fields, { depth: 1 }, caps),
      ],
    ],
    { leadingBlank: true },
  );
}

function renderTrustOutput(
  data: TrustRenderData,
  applyCmd: string,
  suppliedRoot: string | undefined,
  caps: Capabilities,
): string {
  const summaryBlock = renderTrustSummary(data, caps).trimEnd().split('\n');
  const statusLine = data.applied
    ? data.remove
      ? data.removed === null
        ? entry([words('No handoff trust entry was recorded for this workspace.')], { depth: 0, symbol: 'info' }, caps)
        : entry(
            [words(`Revoked workspace CLI handoff trust for ${terminalText(data.root)}.`)],
            { depth: 0, symbol: 'success' },
            caps,
          )
      : entry(
          [
            words(
              `Trusted @inventarch/cli ${terminalText(data.installedVersion ?? '')} for handoff in ${terminalText(data.root)}.`,
            ),
          ],
          { depth: 0, symbol: 'success' },
          caps,
        )
    : data.apply
      ? [
          ...entry([words('Nothing was applied.')], { depth: 0, symbol: 'info' }, caps),
          ...entry(
            commandFacts('Apply with "', applyCmd, '".', 3, caps, [data.root, suppliedRoot]),
            { depth: 0, symbol: 'step' },
            caps,
          ),
        ]
      : [
          ...entry([words('Preview only; nothing was written.')], { depth: 0, symbol: 'info' }, caps),
          ...entry(
            commandFacts('Apply with "', applyCmd, '".', 3, caps, [data.root, suppliedRoot]),
            { depth: 0, symbol: 'step' },
            caps,
          ),
        ];

  return document([summaryBlock, statusLine], { leadingBlank: true });
}

function resolveRemovedRoot(candidate: string): string {
  const tail: string[] = [];
  let cursor = candidate;
  for (;;) {
    try {
      const resolved = realpathSync(cursor);
      return tail.length === 0 ? resolved : join(resolved, ...tail.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return candidate;
      const segment = basename(cursor);
      if (segment !== '') tail.push(segment);
      cursor = parent;
    }
  }
}

function resolveTrustRoot(context: Context, remove: boolean): string {
  const supplied = context.args.value('root');
  if (!remove || supplied === undefined) return requireRoot(context);
  const candidate = resolve(context.host.cwd, supplied);
  if (statSync(candidate, { throwIfNoEntry: false }) !== undefined) return requireRoot(context);
  return resolveRemovedRoot(candidate);
}

async function runTrust(context: Context, options?: RunVersionsOptions): Promise<Result> {
  const { args, caps, host, json } = context;
  const remove = args.flag('remove');
  const apply = args.flag('apply');
  const suppliedRoot = args.value('root');
  const root = resolveTrustRoot(context, remove);

  const again = `ia versions trust${remove ? ' --remove' : ''}`;
  const home = hostHome(host.env, again);
  located(null, homeSrcRemedy(home, again), () => assertIaHomeUsable(home));

  const configPath = join(home, IA_CONFIG);
  const rerunVersions = suppliedRoot === undefined ? 'ia versions' : `ia versions --root ${quote(suppliedRoot)}`;
  const applyCmd = [
    'ia',
    'versions',
    'trust',
    ...(suppliedRoot === undefined ? [] : ['--root', quote(suppliedRoot)]),
    ...(remove ? ['--remove'] : []),
    '--apply',
    '--yes',
  ].join(' ');

  if (remove) {
    const existing = findTrustedWorkspace(home, root);
    if (!apply) {
      const data: TrustRenderData = {
        remove: true,
        apply: false,
        applied: false,
        root,
        home,
        configPath,
        existing,
        removed: null,
      };
      return {
        exitCode: 0,
        stdout: json
          ? JSON.stringify({
              version: 1,
              command: 'versions',
              action: 'trust',
              ...data,
            }) + '\n'
          : renderTrustOutput(data, applyCmd, suppliedRoot, caps),
        stderr: '',
      };
    }

    const previewData: TrustRenderData = {
      remove: true,
      apply: true,
      applied: false,
      root,
      home,
      configPath,
      existing,
      removed: null,
    };
    if (
      !args.flag('yes') &&
      !(await confirm(
        host.interaction,
        renderTrustSummary(previewData, caps),
        'Revoke workspace CLI handoff trust? [y/N] ',
      ))
    ) {
      return {
        exitCode: 0,
        stdout: renderTrustOutput(previewData, applyCmd, suppliedRoot, caps),
        stderr: '',
      };
    }

    host.signal?.throwIfAborted();
    let result: ReturnType<typeof revokeWorkspaceTrust>;
    try {
      result = revokeWorkspaceTrust(home, root);
    } catch (error) {
      if (!(error instanceof Refusal) && (error as { code?: unknown }).code === 'IA-DIST-PATH-UNSAFE') {
        throw new Refusal(
          'IA-DIST-PATH-UNSAFE',
          (error as Error).message,
          3,
          { path: home },
          homeSrcRemedy(home, again),
        );
      }
      throw error;
    }

    const appliedData: TrustRenderData = {
      remove: true,
      apply: true,
      applied: true,
      root,
      home,
      configPath: result.path,
      existing,
      removed: result.removed,
    };
    return {
      exitCode: 0,
      stdout: json
        ? JSON.stringify({
            version: 1,
            command: 'versions',
            action: 'trust',
            ...appliedData,
          }) + '\n'
        : renderTrustOutput(appliedData, applyCmd, suppliedRoot, caps),
      stderr: '',
    };
  }

  // Grant trust: validate workspace CLI pin, installation, and non-committed status first.
  const { dependency, owner, local } = resolveWorkspaceCli(root);
  if (dependency === null) {
    throw new Refusal(
      'IA-CLI-VERSION-UNPINNED',
      `No @inventarch/cli dependency is declared in package.json for ${root}`,
      3,
      { path: root },
      `Pin @inventarch/cli in package.json, then run "${rerunVersions}" to inspect the workspace CLI.`,
    );
  }
  if (local === null) {
    throw new Refusal(
      'IA-CLI-VERSION-NOT-INSTALLED',
      `@inventarch/cli ${dependency.range} (declared in ${dependency.manifest}) is not installed between ${root} and ${owner}`,
      3,
      { path: dependency.manifest },
      `Install the workspace dependencies first, then run "${rerunVersions}" to verify the installed copy.`,
    );
  }
  const checkCommitted = options?.committed ?? committed;
  if (checkCommitted(local.packageRoot)) {
    throw new Refusal(
      'IA-CLI-HANDOFF-COMMITTED',
      `Cannot trust ${local.packageRoot}: git-tracked copies (or copies whose Git status is inconclusive inside a work tree) can never be trusted for handoff`,
      3,
      { path: local.packageRoot },
      `Remove node_modules/@inventarch/cli from Git tracking and reinstall it, then run "${rerunVersions}" to recheck.`,
    );
  }

  const existing = findTrustedWorkspace(home, root);
  if (!apply) {
    const data: TrustRenderData = {
      remove: false,
      apply: false,
      applied: false,
      root,
      home,
      configPath,
      declaredRange: dependency.range,
      installedVersion: local.version,
      packageRoot: local.packageRoot,
      entry: null,
      previous: existing,
    };
    return {
      exitCode: 0,
      stdout: json
        ? JSON.stringify({
            version: 1,
            command: 'versions',
            action: 'trust',
            ...data,
          }) + '\n'
        : renderTrustOutput(data, applyCmd, suppliedRoot, caps),
      stderr: '',
    };
  }

  const previewData: TrustRenderData = {
    remove: false,
    apply: true,
    applied: false,
    root,
    home,
    configPath,
    declaredRange: dependency.range,
    installedVersion: local.version,
    packageRoot: local.packageRoot,
    entry: null,
    previous: existing,
  };
  if (
    !args.flag('yes') &&
    !(await confirm(
      host.interaction,
      renderTrustSummary(previewData, caps),
      `Trust @inventarch/cli ${local.version} in this workspace for handoff? [y/N] `,
    ))
  ) {
    return {
      exitCode: 0,
      stdout: renderTrustOutput(previewData, applyCmd, suppliedRoot, caps),
      stderr: '',
    };
  }

  host.signal?.throwIfAborted();
  let result: ReturnType<typeof grantWorkspaceTrust>;
  try {
    result = grantWorkspaceTrust(home, root, local);
  } catch (error) {
    if (!(error instanceof Refusal) && (error as { code?: unknown }).code === 'IA-DIST-PATH-UNSAFE') {
      throw new Refusal('IA-DIST-PATH-UNSAFE', (error as Error).message, 3, { path: home }, homeSrcRemedy(home, again));
    }
    throw error;
  }

  const appliedData: TrustRenderData = {
    remove: false,
    apply: true,
    applied: true,
    root,
    home,
    configPath: result.path,
    declaredRange: dependency.range,
    installedVersion: local.version,
    packageRoot: local.packageRoot,
    entry: result.entry,
    previous: result.previous,
  };
  return {
    exitCode: 0,
    stdout: json
      ? JSON.stringify({
          version: 1,
          command: 'versions',
          action: 'trust',
          ...appliedData,
        }) + '\n'
      : renderTrustOutput(appliedData, applyCmd, suppliedRoot, caps),
    stderr: '',
  };
}

/** Handler for `ia versions` and `ia versions trust`. */
export async function runVersions(context: Context, options?: RunVersionsOptions): Promise<Result> {
  const { args, caps, host, json } = context;
  const action = args.positionals[0];
  const owned = ownedOptions(findCommand('versions')!);

  if (action === undefined) {
    for (const [name, owner] of Object.entries(owned)) {
      if (args.flag(name) || args.value(name) !== undefined) {
        throw new UsageError(`--${name} applies only to ia versions ${owner}`);
      }
    }
    const root = optionalVersionsRoot(context);
    const view = collectVersionsView({
      root,
      env: host.env,
      packageRoot: host.packageRoot,
      version: host.version,
      ...(options?.committed === undefined ? {} : { committed: options.committed }),
    });
    return {
      exitCode: 0,
      stdout: json ? JSON.stringify(versionsEnvelope(view)) + '\n' : renderVersionsView(view, caps),
      stderr: '',
    };
  }

  if (action !== 'trust') {
    throw new UsageError('Versions action must be trust');
  }

  return runTrust(context, options);
}
