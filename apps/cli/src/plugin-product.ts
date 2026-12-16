/** `ia project <host> --product plugin`: renders a lowered workspace back into a plugin directory, create-only. */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DISTRIBUTION_LIMITS } from '@inventarch/db/distribution';
import type { PluginFile, StandalonePluginHost } from '@inventarch/workspace-runtime/internal/generate';
import {
  comparePlugin,
  HostPluginError,
  inventoryOf,
  lowerPlugin,
  readEntries,
  RESOURCE_ROOT,
  ASSET_ROOT,
} from '@inventarch/workspace-runtime/internal/host-plugin';
import type { Context, Result } from './consumer.js';
import { confirm, Refusal, requireRoot } from './consumer.js';
import { renderPluginFor, renderPluginProductFor } from './host-projection.js';
import {
  checkPluginOut,
  refusedFileNext,
  replaceRepair,
  workspaceFileBytes,
  WorkspaceFileRefusal,
  writeFreshPlugin,
} from './plugin-sources.js';
import { boundedFilesBelow, InventoryError } from './inventory.js';
import { quote } from './render.js';
import { commandPath } from './tracked.js';

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

interface PluginView {
  out: string;
  files: { path: string; sha256: string }[];
}

const renderPluginPlan = (view: PluginView): string =>
  [`Would write ${view.files.length} files to ${view.out}:`, ...view.files.map((file) => `  ${file.path}`), ''].join(
    '\n',
  );

const REFUSED = new Set(['drift', 'missing', 'extra']);

/**
 * A path as the refused-input remedy prints it: as a suggested command prints one (`commandPath`: only while runtime
 * `inertCommandRoot` says no shell acts on it, with forward slashes on win32), otherwise `placeholder`, so a pasted remedy
 * never runs what a folder's name spells.
 */
const printedPath = (path: string, placeholder: string): string => commandPath(path) ?? placeholder;

/** Renders in memory, lowers the result again and proves content-exact plus fixed point; writes nothing. */
function checkPluginProduct(context: Context, root: string): Result {
  const { args, json } = context;
  const systemsRoot = resolve(root, '.ia/src/systems');
  const systems = existsSync(systemsRoot)
    ? readdirSync(systemsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
  if (systems.length !== 1)
    throw new Refusal(
      'IA-PLUGIN-PRODUCT',
      `A lowered workspace holds one system under .ia/src/systems; found ${systems.length}`,
      1,
      { path: root },
      'Run "ia init --help" to lower the plugin into a kit workspace first.',
    );
  const system = systems[0]!;
  const files: readonly PluginFile[] = renderPluginFor(root);
  const given = args.value('compare');
  const compare = given === undefined ? undefined : resolve(context.host.cwd, given);
  if (compare !== undefined && comparedStat(compare, args.positionals[0] ?? 'claude', root)?.isDirectory() !== true)
    throw new Refusal(
      'IA-PLUGIN-INPUT',
      `${compare} is not a plugin directory to compare with`,
      1,
      { path: compare },
      `Choose an existing plugin directory to compare with, then run "ia project ${args.positionals[0] ?? 'claude'} --product plugin --check --compare ${quote(compare)} --root ${quote(root)}".`,
    );
  const diffs =
    compare === undefined ? [] : comparePlugin(readCompared(compare, args.positionals[0] ?? 'claude', root), files);
  const drift = diffs.filter((d) => REFUSED.has(d.status));
  const again = lowerPlugin(inventoryOf(files.map((f) => ({ path: f.path, bytes: f.bytes }))), system);
  const lowered = new Map(again.files.map((f) => [f.path, f.bytes]));
  // Both directions: a lowered file the workspace lacks or holds differently, and a workspace file lowering does not write.
  const stray = [...boundedFilesBelow(root, RESOURCE_ROOT(system)), ...boundedFilesBelow(root, ASSET_ROOT)].filter(
    (path) => !lowered.has(path),
  );
  // Each lowered file is compared with the workspace's own file, read as plugin generation reads one: never through a
  // link or junction, never a second name, within the distribution's file bound.
  const fixedPoint = [
    ...[...lowered]
      .filter(([path, bytes]) => workspaceFileBytes(root, path, DISTRIBUTION_LIMITS.file)?.equals(bytes) !== true)
      .map(([path]) => path),
    ...stray,
  ].sort();
  const report = { compared: compare !== undefined, diffs, drift, fixedPoint, unresolved: again.unresolved };
  if (drift.length > 0 || fixedPoint.length > 0 || again.unresolved.length > 0) {
    const listed = (label: string, items: readonly string[]): string[] =>
      items.length === 0 ? [] : [`${label}: ${items.slice(0, 20).join('; ')}${items.length > 20 ? '; ...' : ''}.`];
    const message = [
      `${drift.length} drifted, ${fixedPoint.length} fixed-point mismatches, ${again.unresolved.length} unresolved.`,
      ...listed('Files', [
        ...drift.map((d) => `${d.path} (${d.status}${d.reason === null ? '' : `: ${d.reason}`})`),
        ...fixedPoint.map((path) => `${path} (fixed point)`),
      ]),
      ...listed('Unresolved', again.unresolved),
    ].join(' ');
    const rerun = `ia project ${args.positionals[0] ?? 'claude'} --product plugin --check${compare === undefined ? '' : ` --compare ${quote(compare)}`} --root ${quote(root)}`;
    throw new Refusal(
      'IA-ROUNDTRIP-DRIFT',
      message,
      1,
      { path: root },
      // With --json the full report is already the refusal's details.
      json
        ? `The full report is in details; correct each file it names, then run "${rerun}" again.`
        : `Run "${rerun} --json" for the full report.`,
      null,
      undefined,
      report,
    );
  }
  return { exitCode: 0, stdout: json ? `${JSON.stringify(report)}\n` : renderCheck(report), stderr: '' };
}

/** What `--compare` names; a path the filesystem will not stat (a folder on its way unreadable, a link loop) refuses as a
 * directory to repair, as reading it would. */
function comparedStat(compare: string, host: string, root: string): ReturnType<typeof statSync> {
  try {
    return statSync(compare, { throwIfNoEntry: false });
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== 'string') throw error;
    throw new Refusal(
      'IA-PLUGIN-INPUT',
      `${compare} cannot be compared as a plugin: ${(error as Error).message}`,
      1,
      { path: compare },
      `Compare with a readable copy of the plugin, then run "ia project ${host} --product plugin --check --compare <plugin-directory> --root ${quote(root)}".`,
    );
  }
}

/**
 * The plugin directory `--compare` names, read as lowering reads a plugin. What it cannot read, an entry the filesystem
 * will not read included, is that directory's to repair, never a file of the workspace, and its remedy says so without
 * suggesting anything be removed from it.
 */
function readCompared(compare: string, host: string, root: string): ReturnType<typeof readEntries> {
  try {
    return readEntries(compare);
  } catch (error) {
    if (error instanceof HostPluginError)
      throw new Refusal(
        error.code,
        `${compare} cannot be compared as a plugin: ${error.message}`,
        1,
        { path: compare },
        `Compare with a copy of the plugin that holds only regular files and folders (no link, and no .git or node_modules entry), then run "ia project ${host} --product plugin --check --compare <plugin-directory> --root ${quote(root)}".`,
      );
    if (typeof (error as NodeJS.ErrnoException).code !== 'string') throw error;
    throw new Refusal(
      'IA-PLUGIN-INPUT',
      `${compare} cannot be compared as a plugin: ${(error as Error).message}`,
      1,
      { path: compare },
      `Compare with a readable copy of the plugin, then run "ia project ${host} --product plugin --check --compare <plugin-directory> --root ${quote(root)}".`,
    );
  }
}

const renderCheck = (report: {
  compared: boolean;
  diffs: { path: string; status: string; rules: readonly string[]; reason: string | null }[];
}): string =>
  [
    report.compared
      ? 'Round trip: content-exact and a fixed point.'
      : 'Round trip: a fixed point (not compared with an original).',
    ...report.diffs
      .filter((d) => d.status !== 'identical')
      .map(
        (d) =>
          `  ${d.path}: ${d.status}${d.rules.length > 0 ? ` (${d.rules.join(', ')})` : ''}${d.reason === null ? '' : ` ${d.reason}`}`,
      ),
    '',
  ].join('\n');

const PLUGIN_HOSTS: ReadonlySet<string> = new Set<StandalonePluginHost>(['claude', 'codex', 'gemini', 'antigravity']);

/** The plugin form's usage, judged before the workspace is read: its host, and `--compare` only with `--check`. */
function pluginUsage(context: Context): StandalonePluginHost {
  const { args } = context;
  const given = args.value('root'),
    option = given === undefined ? '' : ` --root ${quote(given)}`;
  const host = args.positionals[0] ?? '';
  if (!PLUGIN_HOSTS.has(host))
    throw new Refusal(
      'IA-CLI-USAGE',
      `ia project --product plugin takes claude, codex, gemini or antigravity; got ${host}`,
      2,
      null,
      `Run "ia project claude --product plugin --check${option}" to check a lowered plugin.`,
    );
  if (args.flag('check') && host !== 'claude' && host !== 'codex')
    throw new Refusal(
      'IA-CLI-USAGE',
      `ia project --product plugin --check takes claude or codex; got ${host}`,
      2,
      null,
      `Run "ia project claude --product plugin --check${option}" to check a lowered plugin.`,
    );
  const compare = args.value('compare');
  if (compare !== undefined && !args.flag('check'))
    throw new Refusal(
      'IA-CLI-USAGE',
      '--compare needs --check: only the check compares the rendered plugin with an original',
      2,
      null,
      `Run "ia project ${host} --product plugin --check --compare ${quote(compare)}${option}" to compare without writing.`,
    );
  return host as StandalonePluginHost;
}

export async function runPluginProduct(context: Context): Promise<Result> {
  const { args, json } = context;
  const host = pluginUsage(context);
  const root = requireRoot(context);
  const next =
    host === 'claude' || host === 'codex'
      ? `Run "ia project ${host} --product plugin --check --root ${quote(root)}" to compare without writing.`
      : 'Run "ia project --help" for the options, and choose an absent or empty output directory outside the workspace.';
  try {
    if (args.flag('check')) return checkPluginProduct(context, root);
    const given = args.value('out');
    if (given === undefined)
      throw new Refusal('IA-CLI-USAGE', '--product plugin needs --out <directory> or --check', 2, null, next);
    const out = checkPluginOut(root, resolve(context.host.cwd, given));
    const files: readonly PluginFile[] = renderPluginProductFor(root, host);
    const view: PluginView = {
      out,
      files: files.map((file) => ({
        path: file.path,
        sha256: sha(file.bytes),
      })),
    };
    if (!args.flag('apply'))
      return {
        exitCode: 0,
        stdout: json ? `${JSON.stringify({ plan: view })}\n` : renderPluginPlan(view),
        stderr: '',
      };
    if (
      !args.flag('yes') &&
      !(await confirm(context.host.interaction, renderPluginPlan(view), 'Write this plugin? [y/N] '))
    )
      return { exitCode: 0, stdout: `Nothing was applied.${'\n'}`, stderr: '' };
    writeFreshPlugin(view.out, files);
    return {
      exitCode: 0,
      stdout: json ? `${JSON.stringify({ applied: view })}\n` : `Wrote ${files.length} files to ${view.out}.\n`,
      stderr: '',
    };
  } catch (error) {
    const printed = (given: string | undefined, placeholder: string): string =>
      given === undefined ? placeholder : printedPath(resolve(context.host.cwd, given), placeholder);
    const compared = args.value('compare');
    const compareOption = compared === undefined ? '' : ` --compare ${printed(compared, '<plugin-directory>')}`;
    // The command that was refused, to run again once its input is repaired: the check as asked, or the same --out,
    // applying again only when it was asked to apply, and confirming only when the confirmation was given.
    const rerun = args.flag('check')
      ? `"ia project ${host} --product plugin --check${compareOption} --root ${quote(root)}"`
      : `"ia project ${host} --product plugin --out ${printed(args.value('out'), '<directory>')} --root ${quote(root)}${args.flag('apply') ? ' --apply' : ''}${args.flag('apply') && args.flag('yes') ? ' --yes' : ''}" again`;
    if (error instanceof InventoryError)
      throw new Refusal(
        'IA-PLUGIN-INPUT',
        error.message,
        1,
        { path: resolve(root, error.path) },
        `Replace ${error.path} with a real directory inside the workspace and keep its tree within the inventory limits, then run "ia project ${args.positionals[0] ?? 'claude'} --product plugin --check${compareOption} --root ${quote(root)}".`,
      );
    if (error instanceof HostPluginError) {
      // A rerun keeps the comparison the invocation asked for. A refused file of the workspace carries the repair its
      // cause needs, whatever its code.
      const fix =
        error instanceof WorkspaceFileRefusal
          ? refusedFileNext(error, rerun)
          : error.code === 'IA-PLUGIN-OUT'
            ? 'Run "ia project --help" for the options, and choose an absent or empty output directory outside the workspace.'
            : error.code === 'IA-RESOURCE-DIGEST' || error.code === 'IA-PLUGIN-PRODUCT'
              ? 'Run "ia init --help" to lower the plugin again from its source, then project it.'
              : error.code === 'IA-PLUGIN-INPUT'
                ? replaceRepair(rerun)
                : next;
      throw new Refusal(error.code, error.message, 1, { path: root }, fix);
    }
    throw error;
  }
}
