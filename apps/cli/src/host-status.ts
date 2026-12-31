/**
 * Unified read-only host observation matrix and capability-scoped host actions (Stage B / M3).
 *
 * Inspects every host row from `@inventarch/distribution/hosts` across three independent layers:
 * 1. Committed bootstrap (`--commit`), supported for all 5 active hosts (`claude`, `codex`, `gemini`, `antigravity`, `copilot`).
 * 2. Local workspace registration (`ia host <h>`) and projection (`ia project <h>`), supported for the 4 workspace hosts
 *    (`claude`, `codex`, `gemini`, `antigravity`); explicitly unavailable for `copilot` (bootstrap-only) and `planned` for `cursor`.
 * 3. User plugin / bundle state: CLI `--user` is strictly Claude-only; Gemini CLI and Google Antigravity perform lightweight
 *    read-only bundle presence checks with marketplace guidance (`hosts/gemini/ia`, `hosts/antigravity/ia`).
 *
 * Strictly read-only local observation: never starts servers, never invokes external CLIs (`claude`, `gemini`, `git`),
 * and never writes to disk. Actions are capability-scoped per host and are never hidden merely because another host is
 * already registered.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DOOR_PACKAGE, planBootstrap } from '@inventarch/distribution/bootstrap';
import { observeHookRegistration, readHookRegistration } from '@inventarch/distribution/guard-registration';
import { hostVerifier, observeHosts } from '@inventarch/distribution/host-observe';
import type { HostObservation, HostVerifier } from '@inventarch/distribution/host-observe';
import { HOSTS } from '@inventarch/distribution/hosts';
import type { BootstrapFormat, BootstrapHost, HostRow } from '@inventarch/distribution/hosts';
import { resolveIaHome } from '@inventarch/distribution/ia-home';
import { inspectMaterializedPlugin, MARKETPLACE_DIR } from '@inventarch/distribution/plugin-home';
import { observeProjection, PROJECTION_PATHS } from '@inventarch/distribution/projection';
import { readInstalledState } from '@inventarch/distribution/services';
import { PACKET_MARKER } from '@inventarch/runtime';
import type { Fix } from './fix.js';
import { displayFix, iaFix } from './fix.js';
import { HANDOFF_FROM } from './handoff.js';
import type { HostName } from './host-projection.js';
import { readReceipt, renderProjectionFor } from './host-projection.js';
import { MCP_PATH, pinnedRelease, STATE } from './host.js';
import { readMarketplaceRecord } from './marketplace-record.js';
import type { Capabilities, Field, SymbolName } from './render.js';
import { atom, document, entry, fieldRows, headerLine, sectionLabel, terminalText, words } from './render.js';

export type HostModeState =
  | 'current'
  | 'outdated'
  | 'registered'
  | 'stale'
  | 'drift'
  | 'absent'
  | 'conflict'
  | 'unsupported'
  | 'unavailable'
  | 'planned';

export interface HostBootstrapStatus {
  readonly supported: boolean;
  readonly state: HostModeState;
  readonly summary: string;
  readonly files: readonly { readonly path: string; readonly kind: string; readonly action: string }[];
  readonly pinnedDoorVersion: string | null;
  readonly detail: string | null;
}

export interface HostLocalStatus {
  readonly supported: boolean;
  readonly state: HostModeState;
  readonly summary: string;
  readonly mcpPath: string | null;
  readonly files: readonly { readonly path: string; readonly action: string }[];
  readonly hooksSummary: string | null;
  readonly detail: string | null;
}

export interface HostPluginStatus {
  readonly supported: boolean; // true ONLY for 'claude' (CLI --user is Claude-only!)
  readonly bundleAvailable: boolean; // true for 'claude', 'gemini', 'antigravity'
  readonly state: 'installed' | 'outdated' | 'absent' | 'detected' | 'none';
  readonly summary: string;
  readonly guidance: string | null;
}

export type HostActionKind =
  | 'bootstrap-apply'
  | 'bootstrap-remove'
  | 'local-apply'
  | 'local-remove'
  | 'projection-refresh'
  | 'user-plugin-apply'
  | 'user-plugin-remove';

export interface HostAction {
  readonly id: string;
  readonly hostId: string;
  readonly kind: HostActionKind;
  readonly title: string;
  readonly explain: string;
  readonly recommended: boolean;
  readonly fix: Fix;
  readonly changes: readonly string[];
}

export interface HostMatrixRow {
  readonly id: string; // 'claude' | 'codex' | 'gemini' | 'antigravity' | 'copilot' | 'cursor'
  readonly label: string;
  readonly status: 'supported' | 'partial' | 'planned';
  readonly bootstrap: HostBootstrapStatus;
  readonly local: HostLocalStatus;
  readonly plugin: HostPluginStatus;
  readonly actions: readonly HostAction[];
}

export interface HostMatrix {
  readonly root: string | null;
  readonly home: string | null;
  readonly cliVersion: string;
  readonly hosts: readonly HostMatrixRow[];
}

export interface HostMatrixInput {
  readonly root: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home?: string | null | undefined;
  readonly version: string;
  readonly packageRoot: string;
  readonly userHome?: string | undefined;
}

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
    } catch {
      // Malformed JSON falls through to raw-text scan below so a conflict can still surface a detected pin.
    }
  }
  const match = DOOR_VERSION_RE.exec(text);
  return match?.[1] ?? null;
}

function detectPinnedDoorVersion(root: string, row: HostRow): string | null {
  if (row.bootstrap === undefined) return null;
  for (const mcp of row.bootstrap.mcp) {
    const detected = detectDoorVersionFromFile(root, mcp.file, mcp.format);
    if (detected !== null) return detected;
  }
  return null;
}

function inspectBootstrap(row: HostRow, realRoot: string | null, version: string): HostBootstrapStatus {
  if (row.bootstrap === undefined) {
    const planned = row.status === 'planned';
    return {
      supported: false,
      state: planned ? 'planned' : 'unsupported',
      summary: planned ? 'planned' : 'not supported',
      files: [],
      pinnedDoorVersion: null,
      detail: planned ? `${row.label} support is planned.` : null,
    };
  }
  if (realRoot === null) {
    return {
      supported: true,
      state: 'unavailable',
      summary: 'no workspace',
      files: [],
      pinnedDoorVersion: null,
      detail: 'Open an IA workspace to inspect committed bootstrap files.',
    };
  }
  const hostId = row.id as BootstrapHost;
  const pinnedDoorVersion = detectPinnedDoorVersion(realRoot, row);
  try {
    const plan = planBootstrap(realRoot, hostId, version, false);
    const files = plan.files.map((file) => ({
      path: file.path,
      kind: file.kind,
      action: file.action,
    }));
    const allUnchanged = files.length > 0 && files.every((file) => file.action === 'unchanged');
    if (allUnchanged) {
      return {
        supported: true,
        state: 'current',
        summary: pinnedDoorVersion === null ? 'current' : `current (${DOOR_PACKAGE}@${pinnedDoorVersion})`,
        files,
        pinnedDoorVersion,
        detail: null,
      };
    }
    const allCreate = files.length > 0 && files.every((file) => file.action === 'create');
    let hasInstalled = false;
    if (!allCreate) {
      try {
        const removal = planBootstrap(realRoot, hostId, version, true);
        hasInstalled = removal.files.some((file) => file.action !== 'unchanged');
      } catch {
        hasInstalled = files.some((file) => file.action === 'unchanged' || file.action === 'update');
      }
    }
    if (!hasInstalled) {
      return {
        supported: true,
        state: 'absent',
        summary: 'not installed',
        files,
        pinnedDoorVersion,
        detail: null,
      };
    }
    const detail =
      pinnedDoorVersion !== null && pinnedDoorVersion !== version
        ? `Door pinned at ${DOOR_PACKAGE}@${pinnedDoorVersion}; this CLI is ${version}.`
        : 'Bootstrap files differ from the current CLI template.';
    return {
      supported: true,
      state: 'outdated',
      summary:
        pinnedDoorVersion !== null && pinnedDoorVersion !== version
          ? `outdated (${pinnedDoorVersion} -> ${version})`
          : 'outdated',
      files,
      pinnedDoorVersion,
      detail,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const declared = [
      ...row.bootstrap.instructions.map((path) => ({ path, kind: 'instructions' as const })),
      ...row.bootstrap.mcp.map(({ file }) => ({ path: file, kind: 'mcp' as const })),
    ];
    const matchedAny = declared.some(({ path }) => message.includes(path));
    const files = declared.map(({ path, kind }) => ({
      path,
      kind,
      action: matchedAny ? (message.includes(path) ? 'conflict' : 'unchanged') : 'conflict',
    }));
    return {
      supported: true,
      state: 'conflict',
      summary: 'conflict',
      files,
      pinnedDoorVersion,
      detail: message,
    };
  }
}

function observeWorkspaceHostsSafe(
  realRoot: string,
  release: string | null,
  verify: HostVerifier,
): readonly HostObservation[] {
  try {
    const installed = readInstalledState({ root: realRoot, hosts: true, hostRelease: release, verify });
    return installed.hosts ?? [];
  } catch {
    try {
      return observeHosts(realRoot, release, verify);
    } catch {
      return [];
    }
  }
}

interface LocalInspection {
  readonly status: HostLocalStatus;
  readonly hasProjection: boolean;
}

function inspectLocal(
  row: HostRow,
  realRoot: string | null,
  observedByHost: ReadonlyMap<HostName, HostObservation>,
): LocalInspection {
  if (!row.workspace) {
    if (row.bootstrap !== undefined) {
      return {
        hasProjection: false,
        status: {
          supported: false,
          state: 'unsupported',
          summary: 'bootstrap only',
          mcpPath: null,
          files: [],
          hooksSummary: null,
          detail: `${row.label} supports committed bootstrap (--commit) only; local workspace registration is not supported.`,
        },
      };
    }
    return {
      hasProjection: false,
      status: {
        supported: false,
        state: 'planned',
        summary: 'planned',
        mcpPath: null,
        files: [],
        hooksSummary: null,
        detail: `${row.label} support is planned.`,
      },
    };
  }

  const hostName = row.id as HostName;
  const mcpPath = MCP_PATH[hostName];
  if (realRoot === null) {
    return {
      hasProjection: false,
      status: {
        supported: true,
        state: 'unavailable',
        summary: 'no workspace',
        mcpPath,
        files: [],
        hooksSummary: null,
        detail: 'Open an IA workspace to inspect local host registration.',
      },
    };
  }

  const obs = observedByHost.get(hostName);
  const hasMcpState = obs !== undefined || existsSync(resolve(realRoot, STATE.mcp(hostName)));
  const hasProjectionState = existsSync(resolve(realRoot, STATE.projection(hostName)));
  const hasLegacyGuard = hostName === 'claude' && existsSync(resolve(realRoot, STATE.hooks));
  const hasHookGroupsState = hostName === 'claude' && existsSync(resolve(realRoot, STATE.hookGroups));

  let hookSummary: string | null = null;
  let hookDriftCount = 0;
  let hookError: string | null = null;
  if (hostName === 'claude' && (hasHookGroupsState || hasLegacyGuard || hasMcpState || hasProjectionState)) {
    try {
      const reg = readHookRegistration(realRoot);
      const drift = observeHookRegistration(realRoot);
      const blockingDrift = drift.filter((item) => item.drift !== 'foreign');
      const foreignDrift = drift.filter((item) => item.drift === 'foreign');
      hookDriftCount = blockingDrift.length;
      const parts: string[] = [];
      if (reg !== null && reg.groups.length > 0) {
        parts.push(`${reg.groups.length} authored @hook ${reg.groups.length === 1 ? 'group' : 'groups'}`);
      } else if (hasMcpState || hasProjectionState) {
        parts.push('no authored @hook groups');
      }
      if (hasLegacyGuard) parts.push('legacy steward guard pending retirement');
      if (blockingDrift.length > 0) parts.push(`${blockingDrift.length} drifted`);
      if (foreignDrift.length > 0) parts.push(`${foreignDrift.length} unowned`);
      hookSummary = parts.length > 0 ? parts.join('; ') : null;
    } catch (error) {
      hookError = error instanceof Error ? error.message : String(error);
      hookSummary = 'unreadable hook state';
    }
  }

  if (!hasMcpState && !hasProjectionState && !hasLegacyGuard && !hasHookGroupsState) {
    return {
      hasProjection: false,
      status: {
        supported: true,
        state: 'absent',
        summary: 'not registered',
        mcpPath,
        files: [],
        hooksSummary: null,
        detail: null,
      },
    };
  }

  const files: { readonly path: string; readonly action: string }[] = [];
  const details: string[] = [];

  if (obs !== undefined) {
    files.push({
      path: mcpPath,
      action: obs.reasons.includes('mcp-modified') ? 'drift' : obs.status,
    });
    if (obs.status === 'stale') {
      details.push(`Local registration stale (${obs.reasons.join(', ')}).`);
    }
  } else if (hasMcpState) {
    files.push({ path: mcpPath, action: 'stale' });
    details.push(`Ownership state ${STATE.mcp(hostName)} could not be verified.`);
  }

  let projectionHasDrift = false;
  if (hasProjectionState) {
    let driftMap = new Map<string, string>();
    try {
      const observedDrift = observeProjection({
        root: realRoot,
        host: hostName,
        artifacts: null,
        marker: PACKET_MARKER,
      });
      driftMap = new Map(observedDrift.map((item) => [item.path, item.drift]));
      if (observedDrift.length > 0) {
        projectionHasDrift = true;
        details.push(`Projection drift: ${observedDrift.map((item) => `${item.path} (${item.drift})`).join(', ')}.`);
      }
    } catch (error) {
      projectionHasDrift = true;
      details.push(`Projection state unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }

    let receipt = null;
    try {
      receipt = readReceipt(realRoot, hostName);
    } catch (error) {
      projectionHasDrift = true;
      details.push(`Projection receipt unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }

    let packetOutdated = false;
    if (receipt !== null) {
      try {
        const rendered = renderProjectionFor(realRoot, hostName);
        if (rendered.receipt.packetDigest !== receipt.packetDigest) {
          packetOutdated = true;
          projectionHasDrift = true;
          details.push('Projected packet is outdated relative to current .ia/src records.');
        }
      } catch {
        // Non-admitting or incomplete records do not turn observation into a crash.
      }
      const listed = new Set<string>();
      for (const file of receipt.files) {
        listed.add(file.path);
        const drift = driftMap.get(file.path);
        files.push({ path: file.path, action: drift ?? (packetOutdated ? 'outdated' : 'current') });
      }
      for (const [path, drift] of driftMap) {
        if (!listed.has(path)) files.push({ path, action: drift });
      }
    } else {
      if (driftMap.size > 0) {
        for (const [path, drift] of driftMap) files.push({ path, action: drift });
      } else {
        files.push({ path: STATE.projection(hostName), action: 'no-receipt' });
      }
      projectionHasDrift = true;
      if (!details.some((line) => line.includes('receipt'))) {
        details.push(`Projection receipt ${STATE.receipt(hostName)} is missing.`);
      }
    }
  }

  if (hookError !== null) {
    projectionHasDrift = true;
    details.push(`Hook state unreadable: ${hookError}`);
  } else if (hookDriftCount > 0) {
    projectionHasDrift = true;
    details.push(`Claude hook registration has ${hookDriftCount} drifted group(s).`);
  }

  let state: HostModeState;
  let summary: string;
  if (obs?.status === 'stale' || (hasMcpState && obs === undefined)) {
    state = 'stale';
    summary = obs !== undefined && obs.reasons.length > 0 ? `stale (${obs.reasons.join(', ')})` : 'stale';
  } else if (projectionHasDrift) {
    state = 'drift';
    summary = hasMcpState ? 'projection drift' : 'projection only (drift)';
  } else if (hasMcpState) {
    state = 'registered';
    summary = 'registered (written; not observed answering)';
  } else {
    state = 'registered';
    summary = 'projection only';
  }

  return {
    hasProjection: hasProjectionState,
    status: {
      supported: true,
      state,
      summary,
      mcpPath,
      files,
      hooksSummary: hookSummary,
      detail: details.length > 0 ? details.join(' ') : null,
    },
  };
}

function inspectPlugin(
  row: HostRow,
  home: string | null,
  realRoot: string | null,
  userHome: string,
  userVersion: string,
): HostPluginStatus {
  if (row.id === 'claude') {
    if (home === null) {
      return {
        supported: true,
        bundleAvailable: true,
        state: 'absent',
        summary: 'IA home unresolved',
        guidance: 'Set IA_HOME to an absolute directory, or unset it, then run "ia host claude --user --apply".',
      };
    }
    const materialized = inspectMaterializedPlugin(home);
    const recorded = materialized.state === 'absent' ? readMarketplaceRecord(home) : { state: 'absent' as const };
    if (materialized.state === 'ok') {
      const current = materialized.cli === userVersion;
      return {
        supported: true,
        bundleAvailable: true,
        state: current ? 'installed' : 'outdated',
        summary: current
          ? `installed (${materialized.version}, local)`
          : `outdated (rendered by ia ${materialized.cli}; running ${userVersion})`,
        guidance: current
          ? 'Written to IA home; registration with Claude is not checked.'
          : 'Run "ia host claude --user --apply" to update the Claude plugin.',
      };
    }
    if (materialized.state === 'invalid') {
      return {
        supported: true,
        bundleAvailable: true,
        state: 'outdated',
        summary: 'unreadable local plugin',
        guidance: `Plugin under ${join(home, MARKETPLACE_DIR)} cannot be read (${materialized.reason}); run "ia host claude --user --apply".`,
      };
    }
    if (recorded.state === 'present') {
      const current = recorded.cli === userVersion;
      return {
        supported: true,
        bundleAvailable: true,
        state: current ? 'installed' : 'outdated',
        summary: current
          ? `installed (${recorded.plugin} from ${recorded.marketplace})`
          : `outdated (installed by ia ${recorded.cli}; running ${userVersion})`,
        guidance: current
          ? 'Recorded in IA home; registration with Claude is not checked.'
          : 'Run "ia host claude --user --apply" to refresh the Claude plugin.',
      };
    }
    if (recorded.state === 'invalid') {
      return {
        supported: true,
        bundleAvailable: true,
        state: 'outdated',
        summary: 'unreadable marketplace record',
        guidance: `Marketplace install record cannot be read (${recorded.reason}); run "ia host claude --user --apply".`,
      };
    }
    return {
      supported: true,
      bundleAvailable: true,
      state: 'absent',
      summary: 'not installed',
      guidance: 'Install via "ia host claude --user --apply" (from inventarch/marketplace) or add "--local" offline.',
    };
  }

  if (row.id === 'gemini') {
    const detected =
      existsSync(join(userHome, '.gemini', 'extensions', 'ia')) ||
      (realRoot !== null && existsSync(join(realRoot, 'gemini-extension.json')));
    return {
      supported: false,
      bundleAvailable: true,
      state: detected ? 'detected' : 'absent',
      summary: detected ? 'extension bundle detected' : 'extension bundle available',
      guidance:
        'Install the Gemini CLI extension from the inventarch/marketplace bundle hosts/gemini/ia (or render per workspace with "ia project gemini --product plugin --out <directory>"). User-level CLI plugin install is Claude-only.',
    };
  }

  if (row.id === 'antigravity') {
    const detected =
      existsSync(join(userHome, '.gemini', 'config', 'plugins', 'ia')) ||
      (realRoot !== null && existsSync(join(realRoot, '.agents', 'plugins.json')));
    return {
      supported: false,
      bundleAvailable: true,
      state: detected ? 'detected' : 'absent',
      summary: detected ? 'plugin bundle detected' : 'plugin bundle available',
      guidance:
        'Install the Google Antigravity plugin from the inventarch/marketplace bundle hosts/antigravity/ia (or render per workspace with "ia project antigravity --product plugin --out <directory>"). User-level CLI plugin install is Claude-only.',
    };
  }

  return {
    supported: false,
    bundleAvailable: false,
    state: 'none',
    summary: 'none',
    guidance: null,
  };
}

function buildActions(
  row: HostRow,
  realRoot: string | null,
  bootstrap: HostBootstrapStatus,
  local: HostLocalStatus,
  hasProjection: boolean,
  plugin: HostPluginStatus,
): readonly HostAction[] {
  if (row.status === 'planned') return [];
  const actions: HostAction[] = [];

  if (realRoot !== null) {
    if (row.bootstrap !== undefined) {
      const bootstrapFiles = [...row.bootstrap.instructions, ...row.bootstrap.mcp.map((item) => item.file)];
      const applyFix = iaFix(['host', row.id, '--commit'], 'repo').fix;
      if (applyFix !== null) {
        actions.push({
          id: `${row.id}:bootstrap-apply`,
          hostId: row.id,
          kind: 'bootstrap-apply',
          title:
            bootstrap.state === 'outdated'
              ? 'Update committed bootstrap'
              : bootstrap.state === 'current'
                ? 'Re-check committed bootstrap'
                : 'Set up committed bootstrap',
          explain: `Writes committable IA instructions and MCP door entry for ${row.label} with no machine-local paths. Previews before applying.`,
          recommended: bootstrap.state === 'absent' || bootstrap.state === 'outdated',
          fix: applyFix,
          changes: bootstrapFiles,
        });
      }
      if (bootstrap.state === 'current' || bootstrap.state === 'outdated') {
        const removeFix = iaFix(['host', row.id, '--commit', '--remove'], 'repo').fix;
        if (removeFix !== null) {
          actions.push({
            id: `${row.id}:bootstrap-remove`,
            hostId: row.id,
            kind: 'bootstrap-remove',
            title: 'Remove committed bootstrap',
            explain: `Removes the committed IA instruction block and door server entry for ${row.label}. Previews before applying.`,
            recommended: false,
            fix: removeFix,
            changes: bootstrapFiles,
          });
        }
      }
    }

    if (row.workspace) {
      const hostName = row.id as HostName;
      const localPaths = [MCP_PATH[hostName], ...PROJECTION_PATHS[hostName], '.ia/distributions/hosts/'];
      const localApplyFix = iaFix(['host', hostName], 'repo').fix;
      if (localApplyFix !== null) {
        actions.push({
          id: `${hostName}:local-apply`,
          hostId: hostName,
          kind: 'local-apply',
          title:
            local.state === 'stale' || local.state === 'drift'
              ? 'Refresh local registration'
              : local.state === 'registered'
                ? 'Re-apply local registration'
                : 'Register local workspace host',
          explain: `Registers machine-local MCP server and workspace projection for ${row.label} in this checkout. Previews before applying.`,
          recommended: false,
          fix: localApplyFix,
          changes: localPaths,
        });
      }
      if (local.state === 'registered' || local.state === 'stale' || local.state === 'drift') {
        const localRemoveFix = iaFix(['host', hostName, '--remove'], 'repo').fix;
        if (localRemoveFix !== null) {
          actions.push({
            id: `${hostName}:local-remove`,
            hostId: hostName,
            kind: 'local-remove',
            title: 'Remove local registration',
            explain: `Removes machine-local MCP registration, projection files, and ownership state for ${row.label}. Previews before applying.`,
            recommended: false,
            fix: localRemoveFix,
            changes: localPaths,
          });
        }
      }
      if (hasProjection || local.state === 'drift') {
        const projectFix = iaFix(['project', hostName], 'repo').fix;
        if (projectFix !== null) {
          actions.push({
            id: `${hostName}:projection-refresh`,
            hostId: hostName,
            kind: 'projection-refresh',
            title: 'Refresh workspace projection',
            explain: `Re-renders the position packet and generated host files for ${row.label} without changing MCP registration. Previews before applying.`,
            recommended: false,
            fix: projectFix,
            changes: [...PROJECTION_PATHS[hostName], STATE.receipt(hostName)],
          });
        }
      }
    }
  }

  // User-level CLI plugin actions are strictly Claude-only (and remain available outside a workspace).
  if (row.id === 'claude') {
    const pluginApplyFix = iaFix(['host', 'claude', '--user', '--apply'], 'user').fix;
    if (pluginApplyFix !== null) {
      actions.push({
        id: 'claude:user-plugin-apply',
        hostId: 'claude',
        kind: 'user-plugin-apply',
        title:
          plugin.state === 'outdated'
            ? 'Update Claude user plugin'
            : plugin.state === 'installed'
              ? 'Reinstall Claude user plugin'
              : 'Install Claude user plugin',
        explain:
          'Installs or updates the user-level InventArch Claude plugin from inventarch/marketplace. Previews before applying.',
        recommended: false,
        fix: pluginApplyFix,
        changes: ['~/.claude plugin', 'IA home (claude/)'],
      });
    }
    if (plugin.state === 'installed' || plugin.state === 'outdated') {
      const pluginRemoveFix = iaFix(['host', 'claude', '--user', '--remove', '--apply'], 'user').fix;
      if (pluginRemoveFix !== null) {
        actions.push({
          id: 'claude:user-plugin-remove',
          hostId: 'claude',
          kind: 'user-plugin-remove',
          title: 'Remove Claude user plugin',
          explain:
            'Uninstalls the user-level InventArch Claude plugin and removes its local IA home records. Previews before applying.',
          recommended: false,
          fix: pluginRemoveFix,
          changes: ['~/.claude plugin', 'IA home (claude/)'],
        });
      }
    }
  }

  return actions;
}

/** Collects the complete read-only host matrix across every row in `@inventarch/distribution/hosts`. */
export function collectHostMatrix(input: HostMatrixInput): HostMatrix {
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

  const from = input.env[HANDOFF_FROM] ?? '';
  const userVersion = (from === '' ? null : versionAtPackage(from)) ?? input.version;
  const realRoot = resolveRealDirectory(input.root);
  const pinned = pinnedRelease(input.packageRoot);
  const verify = hostVerifier();
  const observedHosts = realRoot === null ? [] : observeWorkspaceHostsSafe(realRoot, pinned.release, verify);
  const observedByHost = new Map<HostName, HostObservation>(observedHosts.map((row) => [row.host, row]));

  const hosts: HostMatrixRow[] = HOSTS.map((row) => {
    const bootstrap = inspectBootstrap(row, realRoot, input.version);
    const localInspection = inspectLocal(row, realRoot, observedByHost);
    const plugin = inspectPlugin(row, home, realRoot, userHome, userVersion);
    const actions = buildActions(
      row,
      realRoot,
      bootstrap,
      localInspection.status,
      localInspection.hasProjection,
      plugin,
    );
    return {
      id: row.id,
      label: row.label,
      status: row.status,
      bootstrap,
      local: localInspection.status,
      plugin,
      actions,
    };
  });

  return {
    root: input.root,
    home,
    cliVersion: input.version,
    hosts,
  };
}

/** Machine-readable `--json` envelope for `ia host status`. */
export function hostStatusEnvelope(matrix: HostMatrix): {
  readonly version: 1;
  readonly command: 'host';
  readonly action: 'status';
  readonly root: string | null;
  readonly home: string | null;
  readonly cliVersion: string;
  readonly hosts: readonly HostMatrixRow[];
} {
  return {
    version: 1,
    command: 'host',
    action: 'status',
    root: matrix.root,
    home: matrix.home,
    cliVersion: matrix.cliVersion,
    hosts: matrix.hosts,
  };
}

function modeSymbol(state: HostModeState | HostPluginStatus['state']): SymbolName {
  switch (state) {
    case 'current':
    case 'registered':
    case 'installed':
    case 'detected':
      return 'success';
    case 'outdated':
    case 'stale':
    case 'drift':
      return 'warning';
    case 'conflict':
      return 'error';
    case 'absent':
      return 'setup';
    case 'unsupported':
    case 'unavailable':
    case 'planned':
    case 'none':
      return 'unreported';
  }
}

/** Renders the read-only host matrix for human terminal output, honoring `color`, `ascii`, and `width`. */
export function renderHostMatrix(matrix: HostMatrix, caps: Capabilities): string {
  const header: readonly string[] = [
    ...headerLine('Hosts', `${matrix.hosts.length} targets`, [{ text: `cli ${matrix.cliVersion}`, column: 35 }], caps),
    ...headerLine('Root', matrix.root === null ? '(no workspace)' : terminalText(matrix.root), [], caps),
    ...headerLine('Home', matrix.home === null ? '(unresolved)' : terminalText(matrix.home), [], caps),
  ];

  const blocks: (readonly string[])[] = [header];

  for (const row of matrix.hosts) {
    const fields: Field[] = [
      {
        symbol: modeSymbol(row.bootstrap.state),
        label: 'bootstrap',
        value: words(terminalText(row.bootstrap.summary)),
        note: row.bootstrap.detail === null ? null : words(terminalText(row.bootstrap.detail), 'dim'),
      },
      {
        symbol: modeSymbol(row.local.state),
        label: 'local',
        value: words(terminalText(row.local.summary)),
        note:
          row.local.detail !== null || row.local.hooksSummary !== null
            ? words(
                terminalText(
                  [row.local.hooksSummary, row.local.detail]
                    .filter((part) => part !== null)
                    .join(caps.ascii ? ' | ' : ' · '),
                ),
                'dim',
              )
            : null,
      },
      {
        symbol: modeSymbol(row.plugin.state),
        label: 'plugin',
        value: words(terminalText(row.plugin.summary)),
        note: row.plugin.guidance === null ? null : words(terminalText(row.plugin.guidance), 'dim'),
      },
    ];
    const recommended = row.actions.find((action) => action.recommended);
    blocks.push([
      sectionLabel(`${row.label} (${row.id}, ${row.status})`, caps),
      ...fieldRows(fields, { depth: 1 }, caps),
      ...(recommended === undefined
        ? []
        : entry(
            [[atom('Recommended:', 'dim', 0), atom(displayFix(recommended.fix), 'cyan', 1)]],
            { depth: 1, symbol: 'step' },
            caps,
          )),
    ]);
  }

  return document(blocks, { leadingBlank: true });
}
