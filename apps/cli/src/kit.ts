/**
 * Unified kit manager (`ia kit`) and kit folder checker (`ia kit check`): Stage B / M5, Decision 4, and
 * `ia-kb design/kit-lifecycle dec-006`.
 *
 * Actions:
 * - `ia kit check [<folder>...] [--json]`: strictly folder-based read-only kit validator; opens no workspace and
 *   refuses `--root` (exit 2).
 * - `ia kit list [--root <path>] [--json]`: read-only offline inventory of installed units, bindings/conflicts,
 *   unknown collections, and local catalog (`collectKitsView`).
 * - `ia kit install ... [--bind] [--replace <key>...] [--root <path>] [--apply] [--yes] [--json]`: two-phase safe
 *   install + bind with pre-install lock/bindings stale guards (`IA-DIST-STALE-PLAN` / `IA-CLI-BINDINGS-CHANGED`),
 *   Phase 1 lock commit, and Phase 2 guarded bindings write that preserves competing edits and reports
 *   `IA-CLI-INSTALLED-BUT-UNBOUND` with an exact single idempotent retry command.
 * - `ia kit bind <kit-id> [--key <k> --capability <c> [--profile <p>]] [--replace <k>...] [--apply] [--yes] [--json]`:
 *   lossless `.ia/bindings.json` planner and concurrency-guarded writer (`planKitBind` / `applyKitBind`).
 * - `ia kit update <unit-id> [--to <range>] [--package ...] [--registry ...] [--catalog ...] [--offline] [--apply]`:
 *   unit-aware update across `package`, `collection`, `release`, and `hosted` (refusing hosted with `--hosted` pin
 *   replacement guidance).
 * - `ia kit remove <unit-id> [--apply] [--yes] [--json]`: explicit unit removal (`planUnitRemoval`) preserving shared
 *   direct requests (`preservedDirect`) and shared members/dependencies (`preservedShared`), failing closed on
 *   `unknownCollections`, updating `.ia/kit-collections.json`, and refreshing registered host projections.
 * - Bare `ia kit`: TTY-gated interactive picker (`canPromptInteractively` + `selectPrompt` on stderr); refuses with
 *   exit 2 under `CI`, piped stdio, `TERM=dumb`, `IA_NO_CONSOLE=1`, or `--json`.
 */
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { DistributionLock, PackageEntry } from '@inventarch/db/distribution';
import { INSTALL_PATHS, lockedHostedKits, version as exactVersion } from '@inventarch/db/distribution';
import { applyInstallation, planInstallation } from '@inventarch/distribution/install';
import {
  intactCollections,
  KIT_COLLECTIONS,
  serializeKitCollections,
  writeKitCollections,
} from '@inventarch/distribution/kit-collections';
import { readInstalledState, readWorkspaceLock } from '@inventarch/distribution/services';
import type { KitReport } from '@inventarch/runtime/method';
import { checkKits, kitFolders } from '@inventarch/runtime/method';
import { parseArguments, UsageError } from './args.js';
import type { CommandSpec } from './commands.js';
import { findCommand, ownedOptions } from './commands.js';
import type { Context, Result } from './consumer.js';
import { confirm, discoverRoot, iaHomeOf, Refusal, requireRoot } from './consumer.js';
import type { Applied, PlanView, Reruns } from './distribute.js';
import {
  applyPlan,
  changeRows,
  collectPlan,
  CONFIRMATION,
  hostDestinations,
  hostRegistryChooser,
  projectionPlanInfo,
  refreshHostProjections,
  registeredProjections,
  renderDeclined,
  renderPlan,
  renderSummary,
  requireProjectionsClean,
} from './distribute.js';
import { actionGrammar, displayFix } from './fix.js';
import type {
  BindingConflict,
  BindingEntry,
  BindingsDocument,
  BindingsSnapshot,
  KitBindPlan,
  KitBindWriteHooks,
  KitRecommendation,
} from './kit-bind.js';
import {
  applyKitBind,
  BINDING_ENTRIES,
  captureBindingsSnapshot,
  captureLockSnapshot,
  extractKitBindingMetadata,
  planKitBind,
  sameBindingsSnapshot,
  sameLockSnapshot,
  writeBindingsGuarded,
} from './kit-bind.js';
import type { KitAction, KitCatalogRow, KitsView, KitUnitKind, KitUnitRow, UnitRemovalPlan } from './kit-catalog.js';
import { collectKitsView, planUnitRemoval } from './kit-catalog.js';
import { npmRunner, packageSpec, parseHostedArguments } from './kits-package.js';
import type { SelectPromptOptions } from './prompts.js';
import { canPromptInteractively, selectPrompt } from './prompts.js';
import type { AdviceContext, Capabilities, Field, SymbolName } from './render.js';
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
import { codeOf } from './session.js';

const ACTIONS = ['check', 'list', 'install', 'bind', 'update', 'remove'] as const;
type KitVerbAction = (typeof ACTIONS)[number];

const KIT_ACTION_FLAGS = [
  'package',
  'hosted',
  'archive',
  'manifest',
  'registry',
  'catalog',
  'offline',
  'bind',
  'key',
  'capability',
  'profile',
  'replace',
  'to',
  'apply',
] as const;

const LANGUAGE_ID = 'inventarch/language';
const ACTIVE_BINDING_KEY = /^(?:work|delivery|knowledge)\.(?:[a-z][a-z0-9-]*|\*)$/;
const HOSTED_NO_ARCHIVE_NOTICE = 'hosted kit has no local archive for recommendations';
const REQUEST_ID_RE = /^([a-z][a-z0-9.-]*\/[a-z][a-z0-9-]*)(?:@(.+))?$/;

const ASCII_MAP: readonly (readonly [string, string])[] = [
  ['…', '...'],
  ['·', '-'],
  ['→', '->'],
  ['←', '<-'],
  ['—', '-'],
  ['–', '-'],
  ['×', 'x'],
  ['›', '>'],
  ['✔', '+'],
  ['✖', 'x'],
  ['▲', '!'],
  ['○', 'o'],
  ['•', '*'],
  ['‘', "'"],
  ['’', "'"],
  ['“', '"'],
  ['”', '"'],
];

function cleanText(text: string, ascii: boolean): string {
  const safe = terminalText(text);
  if (!ascii) return safe;
  const mapped = ASCII_MAP.reduce((out, [from, to]) => out.replaceAll(from, to), safe);
  return mapped.replace(/[^\x20-\x7e]/gu, '?');
}

function optionPresent(args: Context['args'], name: string, kind: 'boolean' | 'value'): boolean {
  return kind === 'boolean' ? args.flag(name) : args.list(name).length > 0;
}

function firstKitActionFlag(args: Context['args'], command: CommandSpec): string | null {
  for (const name of KIT_ACTION_FLAGS) {
    const spec = command.grammar.options.find((option) => option.name === name);
    if (spec !== undefined && optionPresent(args, name, spec.kind)) return `--${name}`;
  }
  return null;
}

/**
 * Enforces `actionGrammar` (`owns` and `forbids`) before any filesystem or workspace read, throwing `UsageError`
 * (exit 2). Preserves `ia kit check --root <path>` refusal as `IA-CLI-USAGE`.
 */
function enforceKitActionGrammar(command: CommandSpec, action: KitVerbAction, args: Context['args']): void {
  const grammar = actionGrammar(command, action);
  if (grammar === null) throw new UsageError('Kit action must be check, list, install, bind, update or remove');
  const allowed = new Set(grammar.options.map((option) => option.name));
  const owned = ownedOptions(command);
  for (const option of command.grammar.options) {
    if (allowed.has(option.name)) continue;
    if (!optionPresent(args, option.name, option.kind)) continue;
    if (action === 'check' && option.name === 'root') {
      throw new UsageError('ia kit check reads the folders it is given; --root is not accepted for this action');
    }
    const owner = owned[option.name];
    if (owner !== undefined && owner !== action) {
      throw new UsageError(`--${option.name} applies only to ia kit ${owner}`);
    }
    throw new UsageError(`Option --${option.name} is not accepted for ia kit ${action}`);
  }
}

function optionalKitRoot(context: Context): string | null {
  if (context.args.value('root') !== undefined) return requireRoot(context);
  const found = discoverRoot(context.host.cwd, iaHomeOf(context.host.env));
  return found === undefined ? null : realpathSync(found);
}

function rootSuffix(suppliedRoot: string | undefined): string {
  return suppliedRoot === undefined ? '' : ` --root ${quote(suppliedRoot)}`;
}

// ---- `ia kit check` (strictly folder-based, preserved verbatim) ----------------------------------------------------

/** What this command does not check yet; printed so a pass is not read as more than it is. */
export const KIT_CHECK_NOT_CHECKED = [
  "the steward's name",
  'the paired authoring agents',
  'the kit-contract cases',
  'a runner for every contract and check record',
  'that every version a plugin names is published',
] as const;

export interface KitCheckEnvelope {
  readonly version: 1;
  readonly ok: boolean;
  readonly kits: readonly KitReport[];
  readonly notChecked: readonly string[];
}
export const kitCheckEnvelope = (kits: readonly KitReport[]): KitCheckEnvelope => ({
  version: 1,
  ok: kits.every((kit) => kit.ok),
  kits,
  notChecked: KIT_CHECK_NOT_CHECKED,
});

const verdict = (kit: KitReport): string =>
  !kit.ok
    ? 'fails'
    : kit.ready
      ? 'passes the spec: its next release may be 1.0.0'
      : kit.findings.length
        ? `passes; ${kit.findings.length} to settle before 1.0.0`
        : 'passes';

export function renderKitCheck(kits: readonly KitReport[], caps: Capabilities): string {
  const failed = kits.filter((kit) => !kit.ok).length;
  return document([
    ...kits.map((kit) => [
      ...headerLine(
        'Kit',
        `${kit.id ?? kit.folder} ${kit.version ?? ''}`.trim(),
        [{ text: kit.class ?? 'no class', column: 50 }],
        caps,
      ),
      ...entry(
        [words(verdict(kit))],
        { depth: 1, symbol: kit.ok ? (kit.findings.length ? 'warning' : 'success') : 'error' },
        caps,
      ),
      ...kit.findings.flatMap((finding) =>
        entry(
          [words(`${finding.rule}: ${finding.message}`)],
          { depth: 1, symbol: finding.fails ? 'error' : 'info' },
          caps,
        ),
      ),
    ]),
    entry(
      [
        words(
          `${kits.length} kit${kits.length === 1 ? '' : 's'} checked, ${failed} failing. Not checked: ${KIT_CHECK_NOT_CHECKED.join('; ')}.`,
        ),
      ],
      { depth: 0, symbol: failed ? 'error' : 'success' },
      caps,
    ),
  ]);
}

function runKitCheck(context: Context, folders: readonly string[]): Result {
  const { caps, json, host } = context;
  const paths = (folders.length ? folders : ['.']).map((folder) =>
    isAbsolute(folder) ? resolve(folder) : resolve(host.cwd, folder),
  );
  for (const path of paths) {
    if (kitFolders(path).length === 0) {
      throw new Refusal(
        'IA-CLI-KIT-NOT-FOUND',
        `${path} is not a kit folder and none of its immediate subfolders is: a kit folder has a releases.json or a .ia/release.json`,
        3,
        { path },
        'Run "ia kit check <folder>" naming a kit folder or the folder that holds your kits.',
      );
    }
  }
  const kits = checkKits(paths);
  const exitCode = kits.every((kit) => kit.ok) ? 0 : 1;
  return json
    ? { exitCode, stdout: JSON.stringify(kitCheckEnvelope(kits)) + '\n', stderr: '' }
    : { exitCode, stdout: renderKitCheck(kits, caps), stderr: '' };
}

// ---- `ia kit list` -------------------------------------------------------------------------------------------------

export interface KitListEnvelope {
  readonly version: 1;
  readonly command: 'kit list';
  readonly root: string | null;
  readonly home: string;
  readonly units: readonly KitUnitRow[];
  readonly catalog: readonly KitCatalogRow[];
  readonly unknownCollections: KitsView['unknownCollections'];
  readonly bindings: KitsView['bindings'];
  readonly problems: readonly string[];
  readonly attentionCount: number;
}

export function kitListEnvelope(view: KitsView): KitListEnvelope {
  return {
    version: 1,
    command: 'kit list',
    root: view.root,
    home: view.home,
    units: view.units,
    catalog: view.catalog,
    unknownCollections: view.unknownCollections,
    bindings: view.bindings,
    problems: view.problems,
    attentionCount: view.attentionCount,
  };
}

function unitSymbol(status: KitUnitRow['status']): SymbolName {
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

function formatEntryInline(
  item: { readonly kit: string; readonly capability: string; readonly profile?: string | undefined },
  ascii: boolean,
): string {
  const base = `${cleanText(item.kit, ascii)}:${cleanText(item.capability, ascii)}`;
  return item.profile !== undefined ? `${base} (${cleanText(item.profile, ascii)})` : base;
}

export function renderKitList(view: KitsView, caps: Capabilities): string {
  const ascii = caps.ascii;
  const clean = (value: string): string => cleanText(value, ascii);
  const summaryParts = [
    `${view.units.length} installed`,
    `${view.catalog.length} catalog`,
    `${view.bindings.rows.length} ${view.bindings.rows.length === 1 ? 'binding' : 'bindings'}`,
    ...(view.bindings.conflictCount > 0
      ? [`${view.bindings.conflictCount} ${view.bindings.conflictCount === 1 ? 'conflict' : 'conflicts'}`]
      : []),
  ];

  const blocks: (readonly string[])[] = [
    [
      ...headerLine('Kits', summaryParts.join(', '), [], caps),
      ...headerLine('Root', view.root === null ? '(no workspace)' : clean(view.root), [], caps),
      ...headerLine('Home', clean(view.home), [], caps),
    ],
  ];

  if (view.root === null) {
    blocks.push([
      sectionLabel('Installed', caps),
      ...entry(
        [words('No workspace open; run inside a workspace or pass --root to inspect installed kits.')],
        { depth: 1, symbol: 'info' },
        caps,
      ),
    ]);
  } else if (view.units.length === 0) {
    blocks.push([
      sectionLabel('Installed', caps),
      ...entry([words('No kits installed in this workspace.')], { depth: 1, symbol: 'info' }, caps),
    ]);
  } else {
    const unitFields: Field[] = view.units.map((unit) => {
      const notes: string[] = [];
      for (const member of unit.members) {
        if (member.hosted) {
          notes.push(`${clean(member.id)}: ${clean(member.warning ?? HOSTED_NO_ARCHIVE_NOTICE)}`);
        } else {
          if (member.conflictKeys.length > 0) {
            notes.push(
              `${clean(member.id)} conflicts: ${member.conflictKeys.map(clean).join(', ')} (preserved; pass --replace <key> to overwrite)`,
            );
          }
          if (member.warning !== null && member.warning !== '') {
            notes.push(`${clean(member.id)}: ${clean(member.warning)}`);
          }
        }
      }
      if (unit.updateAvailable !== null) {
        notes.push(`update available: ${clean(unit.updateAvailable)}`);
      }
      return {
        symbol: unitSymbol(unit.status),
        label: clean(`${unit.id}@${unit.version}`),
        value: [atom(`[${unit.kind}]`, 'cyan', 0), ...words(clean(unit.summary))],
        note: notes.length === 0 ? null : words(notes.join('; '), 'dim'),
      };
    });
    blocks.push([sectionLabel('Installed', caps), ...fieldRows(unitFields, { depth: 1 }, caps)]);
  }

  if (view.root !== null) {
    if (view.bindings.error !== null) {
      blocks.push([
        sectionLabel('Bindings', caps),
        ...entry([words(clean(view.bindings.error))], { depth: 1, symbol: 'error' }, caps),
      ]);
    } else if (view.bindings.rows.length === 0) {
      blocks.push([
        sectionLabel('Bindings', caps),
        ...entry([words('No bindings configured in .ia/bindings.json.')], { depth: 1, symbol: 'info' }, caps),
      ]);
    } else {
      const bindingFields: Field[] = view.bindings.rows.map((row) => {
        const targets = row.entries.map((item) => formatEntryInline(item, ascii)).join(', ');
        const notes: string[] = [];
        if (row.conflict) notes.push('conflict');
        if (row.uninstalledKits.length > 0) {
          notes.push(`uninstalled: ${row.uninstalledKits.map(clean).join(', ')}`);
        }
        return {
          symbol: row.conflict ? 'warning' : 'success',
          label: clean(row.key),
          value: words(targets),
          note: notes.length === 0 ? null : words(notes.join('; '), 'yellow'),
        };
      });
      blocks.push([sectionLabel('Bindings', caps), ...fieldRows(bindingFields, { depth: 1 }, caps)]);
    }
  }

  if (view.unknownCollections.length > 0) {
    blocks.push([
      sectionLabel('Unknown collections', caps),
      ...view.unknownCollections.flatMap((unknown) =>
        entry(
          [
            words(
              `${clean(unknown.id)} (members: ${unknown.members.length === 0 ? 'none' : unknown.members.map(clean).join(', ')}); removal fails closed until collection identity is restored.`,
            ),
          ],
          { depth: 1, symbol: 'warning' },
          caps,
        ),
      ),
    ]);
  }

  if (view.problems.length > 0) {
    blocks.push([
      sectionLabel('Problems', caps),
      ...view.problems.flatMap((problem) => entry([words(clean(problem))], { depth: 1, symbol: 'warning' }, caps)),
    ]);
  }

  if (view.catalog.length > 0) {
    const catalogFields: Field[] = view.catalog.map((item) => {
      const label = item.version !== null ? `${item.id}@${item.version}` : item.id;
      return {
        symbol: item.installed ? 'success' : 'setup',
        label: clean(label),
        value: [
          atom(`[${item.origin}]`, 'dim', 0),
          ...(item.installed ? [atom('[installed]', 'green', 1)] : []),
          ...words(clean(item.summary)),
        ],
      };
    });
    blocks.push([sectionLabel('Catalog', caps), ...fieldRows(catalogFields, { depth: 1 }, caps)]);
  }

  return document(blocks, { leadingBlank: true });
}

function runKitList(context: Context): Result {
  const { args, caps, host, json } = context;
  const root = optionalKitRoot(context);
  const registry = args.value('registry');
  const env = registry !== undefined ? { ...host.env, IA_REGISTRY: registry } : host.env;
  const view = collectKitsView({ root, env, cwd: host.cwd });
  return json
    ? { exitCode: 0, stdout: JSON.stringify(kitListEnvelope(view)) + '\n', stderr: '' }
    : { exitCode: 0, stdout: renderKitList(view, caps), stderr: '' };
}

// ---- `ia kit bind` -------------------------------------------------------------------------------------------------

function kitBindInvocation(context: Context, kitId: string): string {
  const { args } = context;
  const parts = ['ia', 'kit', 'bind', quote(kitId)];
  const key = args.value('key');
  const capability = args.value('capability');
  const profile = args.value('profile');
  if (key !== undefined) parts.push('--key', quote(key));
  if (capability !== undefined) parts.push('--capability', quote(capability));
  if (profile !== undefined) parts.push('--profile', quote(profile));
  for (const replaceKey of args.list('replace')) parts.push('--replace', quote(replaceKey));
  const root = args.value('root');
  if (root !== undefined) parts.push('--root', quote(root));
  return parts.join(' ');
}

function kitBindEnvelope(plan: KitBindPlan, applied: boolean, path: string | null): unknown {
  return {
    version: 1,
    command: 'kit bind',
    root: plan.root,
    kitId: plan.kitId,
    hosted: plan.hosted,
    source: plan.metadata.source,
    warning: plan.metadata.warning,
    additions: plan.additions,
    replacements: plan.replacements,
    unchanged: plan.unchanged,
    conflicts: plan.conflicts,
    wouldWrite: plan.wouldWrite,
    applied,
    path,
  };
}

function bindChangeBlocks(
  plan: Pick<KitBindPlan, 'hosted' | 'additions' | 'replacements' | 'unchanged' | 'conflicts'> & {
    readonly hostedSkipped?: readonly { readonly kitId: string; readonly warning: string }[] | undefined;
    readonly warnings?: readonly { readonly kitId: string; readonly warning: string }[] | undefined;
    readonly metadataWarning?: string | null | undefined;
  },
  caps: Capabilities,
): readonly (readonly string[])[] {
  const ascii = caps.ascii;
  const clean = (value: string): string => cleanText(value, ascii);
  const arrow = ascii ? '->' : '→';
  const blocks: (readonly string[])[] = [];

  if (plan.hosted) {
    blocks.push([
      ...entry([words(clean(plan.metadataWarning ?? HOSTED_NO_ARCHIVE_NOTICE))], { depth: 1, symbol: 'warning' }, caps),
      ...entry(
        [words('No recommendations were fabricated and nothing was written.')],
        { depth: 1, symbol: 'info' },
        caps,
      ),
    ]);
    return blocks;
  }

  for (const skipped of plan.hostedSkipped ?? []) {
    blocks.push(
      entry(
        [words(`${clean(skipped.kitId)}: ${clean(skipped.warning)} (skipped; no recommendations fabricated).`)],
        { depth: 1, symbol: 'warning' },
        caps,
      ),
    );
  }

  const rows: Field[] = [
    ...plan.additions.map(
      (rec): Field => ({
        symbol: 'added',
        label: clean(rec.key),
        value: words(formatEntryInline(rec, ascii)),
      }),
    ),
    ...plan.replacements.map(
      (rep): Field => ({
        symbol: 'updated',
        label: clean(rep.key),
        value: words(
          `${rep.previous.map((item) => formatEntryInline(item, ascii)).join(', ')} ${arrow} ${formatEntryInline(rep.proposed, ascii)}`,
        ),
      }),
    ),
    ...plan.unchanged.map(
      (rec): Field => ({
        symbol: 'info',
        label: clean(rec.key),
        value: words(`${formatEntryInline(rec, ascii)} (unchanged)`),
      }),
    ),
    ...plan.conflicts.map(
      (conflict): Field => ({
        symbol: 'warning',
        label: clean(conflict.key),
        value: words(
          `kept ${conflict.existing.map((item) => formatEntryInline(item, ascii)).join(', ')}; proposed ${formatEntryInline(conflict.proposed, ascii)}`,
        ),
        note: words(`Preserved existing binding. Pass --replace ${clean(conflict.key)} to overwrite.`, 'dim'),
      }),
    ),
  ];

  if (rows.length > 0) {
    blocks.push([sectionLabel('Bindings', caps), ...fieldRows(rows, { depth: 1 }, caps)]);
  } else {
    blocks.push([
      sectionLabel('Bindings', caps),
      ...entry([words('No recommended or requested bindings to change.')], { depth: 1, symbol: 'info' }, caps),
    ]);
  }

  if (plan.metadataWarning !== undefined && plan.metadataWarning !== null && plan.metadataWarning !== '') {
    blocks.push(entry([words(clean(plan.metadataWarning))], { depth: 1, symbol: 'warning' }, caps));
  }
  for (const warn of plan.warnings ?? []) {
    blocks.push(entry([words(`${clean(warn.kitId)}: ${clean(warn.warning)}`)], { depth: 1, symbol: 'warning' }, caps));
  }

  return blocks;
}

function renderKitBindSummary(plan: KitBindPlan, caps: Capabilities): string {
  const clean = (value: string): string => cleanText(value, caps.ascii);
  return document(
    [
      [
        ...headerLine('Bind', clean(plan.kitId), [{ text: `source ${plan.metadata.source}`, column: 42 }], caps),
        ...headerLine('Root', clean(plan.root), [], caps),
      ],
      ...bindChangeBlocks({ ...plan, metadataWarning: plan.metadata.warning }, caps),
      [
        sectionLabel('Would write', caps),
        ...entry([[atom('.ia/bindings.json', 'cyan', 0)]], { depth: 1, symbol: 'info' }, caps),
      ],
    ],
    { leadingBlank: true },
  );
}

function renderKitBind(
  plan: KitBindPlan,
  applied: boolean,
  invocation: string,
  caps: Capabilities,
  suppliedRoot?: string,
  advice?: AdviceContext,
): string {
  const clean = (value: string): string => cleanText(value, caps.ascii);
  const statusBlock = plan.hosted
    ? []
    : applied
      ? [
          entry(
            [
              words(
                `Updated .ia/bindings.json (${plan.additions.length} added, ${plan.replacements.length} replaced, ${plan.conflicts.length} ${plan.conflicts.length === 1 ? 'conflict' : 'conflicts'} preserved).`,
              ),
            ],
            { depth: 1, symbol: 'success' },
            caps,
          ),
        ]
      : [
          entry(
            [
              words(
                plan.wouldWrite
                  ? 'This is a preview. Nothing has been written.'
                  : 'No binding changes to write. Nothing has been written.',
              ),
            ],
            { depth: 1, symbol: 'info' },
            caps,
          ),
        ];

  const blocks: (readonly string[])[] = [
    [
      ...headerLine('Bind', clean(plan.kitId), [{ text: `source ${plan.metadata.source}`, column: 42 }], caps),
      ...headerLine('Root', clean(plan.root), [], caps),
    ],
    ...statusBlock,
    ...bindChangeBlocks({ ...plan, metadataWarning: plan.metadata.warning }, caps),
  ];

  if (!applied && plan.wouldWrite) {
    blocks.push([
      sectionLabel('Would write', caps),
      ...entry([[atom('.ia/bindings.json', 'cyan', 0)]], { depth: 1, symbol: 'info' }, caps),
    ]);
    blocks.push(
      entry(
        commandFacts('Apply with "', `${invocation} --apply --yes`, '".', 3, caps, [plan.root, suppliedRoot], advice),
        { depth: 0, symbol: 'step' },
        caps,
      ),
    );
  }

  return document(blocks, { leadingBlank: true });
}

/** Runs `ia kit bind` with an optional `beforeWrite` concurrency test seam. */
export async function runKitBindWithHooks(context: Context, hooks?: KitBindWriteHooks): Promise<Result> {
  const { args, caps, host, json, command } = context;
  const [action, ...rest] = args.positionals;
  if (action !== 'bind') throw new UsageError('Kit action must be bind');
  enforceKitActionGrammar(command, 'bind', args);
  if (rest.length !== 1) {
    throw new UsageError(rest.length === 0 ? 'Expected <kit-id>' : `Unexpected argument ${rest[1]}`);
  }
  const kitId = rest[0]!;
  const root = requireRoot(context);
  const rooted = args.value('root') !== undefined;
  const plan = planKitBind({
    root,
    kitId,
    env: host.env,
    key: args.value('key'),
    capability: args.value('capability'),
    profile: args.value('profile'),
    replace: args.list('replace'),
    rooted,
  });
  const invocation = kitBindInvocation(context, kitId);
  const render = (applied: boolean, path: string | null): Result =>
    json
      ? { exitCode: 0, stdout: JSON.stringify(kitBindEnvelope(plan, applied, path)) + '\n', stderr: '' }
      : { exitCode: 0, stdout: renderKitBind(plan, applied, invocation, caps, args.value('root'), host), stderr: '' };

  host.signal?.throwIfAborted();
  if (!args.flag('apply') || !plan.wouldWrite) return render(false, null);

  if (
    !args.flag('yes') &&
    !(await confirm(host.interaction, renderKitBindSummary(plan, caps), 'Apply these binding changes? [y/N] '))
  ) {
    return {
      exitCode: 0,
      stdout: document(
        [
          entry([words('Nothing was applied.')], { depth: 0, symbol: 'info' }, caps),
          entry(
            commandFacts(
              'Apply with "',
              `${invocation} --apply --yes`,
              '".',
              3,
              caps,
              [plan.root, args.value('root')],
              host,
            ),
            { depth: 0, symbol: 'step' },
            caps,
          ),
        ],
        { leadingBlank: true },
      ),
      stderr: '',
    };
  }

  host.signal?.throwIfAborted();
  const applied = applyKitBind(plan, hooks);
  return render(applied.applied, applied.path);
}

// ---- `ia kit install [--bind]` (two-phase safe install + bind) -----------------------------------------------------

export interface KitInstallHooks {
  readonly beforeInstallApply?: (() => void | Promise<void>) | undefined;
  readonly afterInstallBeforeBind?: (() => void | Promise<void>) | undefined;
  readonly beforeBindingsWrite?: (() => void) | undefined;
}

interface MultiKitBindPlan {
  readonly targetKits: readonly string[];
  readonly nonHostedTargets: readonly string[];
  readonly hostedSkipped: readonly { readonly kitId: string; readonly warning: string }[];
  readonly additions: readonly KitRecommendation[];
  readonly replacements: readonly {
    readonly key: string;
    readonly previous: readonly BindingEntry[];
    readonly proposed: KitRecommendation;
  }[];
  readonly unchanged: readonly KitRecommendation[];
  readonly conflicts: readonly BindingConflict[];
  readonly warnings: readonly { readonly kitId: string; readonly warning: string }[];
  readonly nextDoc: BindingsDocument | null;
  readonly wouldWrite: boolean;
}

function setDataProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function cloneJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneJson);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) setDataProp(out, k, cloneJson(v));
  return out;
}

function cloneEntry(item: BindingEntry): BindingEntry {
  const out: Record<string, unknown> = { kit: item.kit, capability: item.capability };
  if (item.profile !== undefined) setDataProp(out, 'profile', item.profile);
  for (const [k, v] of Object.entries(item)) {
    if (k === 'kit' || k === 'capability' || k === 'profile') continue;
    setDataProp(out, k, cloneJson(v));
  }
  return out as BindingEntry;
}

function matchesSingle(existing: readonly BindingEntry[], rec: KitRecommendation): boolean {
  if (existing.length !== 1) return false;
  const only = existing[0]!;
  return (
    only.kit === rec.kit &&
    only.capability === rec.capability &&
    (only.profile ?? undefined) === (rec.profile ?? undefined)
  );
}

function validateReplaceKey(key: string, path: string, rootFlag: string): void {
  if (key === 'development' || key.startsWith('development.')) {
    const suggested = key === 'development' ? 'delivery' : `delivery${key.slice('development'.length)}`;
    throw new Refusal(
      'IA-CLI-BINDINGS-MALFORMED',
      `key ${key}: the development entry point is retired and replaced by delivery; write ${suggested} instead`,
      3,
      { path },
      `Run "ia doctor${rootFlag}" to inspect workspace bindings.`,
    );
  }
  if (!ACTIVE_BINDING_KEY.test(key)) {
    throw new Refusal(
      'IA-CLI-BINDINGS-MALFORMED',
      `Invalid binding key ${key}: expected <entry>.<activity> with entry in ${BINDING_ENTRIES.join(', ')}`,
      3,
      { path },
      `Run "ia doctor${rootFlag}" to inspect workspace bindings.`,
    );
  }
}

function targetKitIdsForInstall(
  planned: PlanView,
  rest: readonly string[],
  kitsPackage: string | undefined,
  hostedSpecs: readonly { readonly spec: string }[],
): readonly string[] {
  const ids = new Set<string>();
  if (hostedSpecs.length > 0) {
    for (const item of hostedSpecs) {
      const at = item.spec.indexOf('@');
      ids.add(at === -1 ? item.spec : item.spec.slice(0, at));
    }
  } else if (kitsPackage !== undefined) {
    const { name } = packageSpec(kitsPackage, 'ia kit install --package <name>@<version>');
    const pkgEntry = (planned.plan.lock.entries ?? []).find(
      (item): item is PackageEntry => item.kind === 'package' && item.name === name,
    );
    for (const kit of pkgEntry?.kits ?? []) {
      if (kit.id !== LANGUAGE_ID) ids.add(kit.id);
    }
  } else {
    const collectionsById = new Map(planned.collections.map((row) => [row.id, row.members]));
    for (const raw of rest) {
      const match = REQUEST_ID_RE.exec(raw);
      const id = match?.[1] ?? raw;
      const members = collectionsById.get(id);
      if (members !== undefined) {
        for (const member of members) {
          if (member !== LANGUAGE_ID) ids.add(member);
        }
      } else if (id !== LANGUAGE_ID) {
        ids.add(id);
      }
    }
  }
  return [...ids].sort();
}

function planBindingsForKits(input: {
  readonly root: string;
  readonly lock: DistributionLock;
  readonly kitIds: readonly string[];
  readonly beforeBindings: BindingsSnapshot;
  readonly replaceKeys: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly suppliedRoot: string | undefined;
}): MultiKitBindPlan {
  const rootFlag = rootSuffix(input.suppliedRoot);
  for (const key of input.replaceKeys) validateReplaceKey(key, input.beforeBindings.path, rootFlag);

  const baseDoc: BindingsDocument = input.beforeBindings.doc ?? {
    format: 1,
    bindings: {},
    singleKeys: new Set<string>(),
    precedence: [],
    defaults: {},
    hasPrecedence: false,
    hasDefaults: false,
    extraTopLevel: {},
  };

  const replaceSet = new Set(input.replaceKeys);
  const nextBindings: Record<string, readonly BindingEntry[]> = {};
  for (const [k, entries] of Object.entries(baseDoc.bindings)) {
    setDataProp(
      nextBindings,
      k,
      entries.map((item) => cloneEntry(item)),
    );
  }
  const nextSingleKeys = new Set<string>(baseDoc.singleKeys);

  const nonHostedTargets: string[] = [];
  const hostedSkipped: { readonly kitId: string; readonly warning: string }[] = [];
  const additions: KitRecommendation[] = [];
  const replacements: {
    readonly key: string;
    readonly previous: readonly BindingEntry[];
    readonly proposed: KitRecommendation;
  }[] = [];
  const unchanged: KitRecommendation[] = [];
  const conflicts: BindingConflict[] = [];
  const warnings: { readonly kitId: string; readonly warning: string }[] = [];

  for (const kitId of input.kitIds) {
    const meta = extractKitBindingMetadata(input.root, kitId, input.lock, input.env);
    if (meta.hosted) {
      hostedSkipped.push({ kitId, warning: meta.warning ?? HOSTED_NO_ARCHIVE_NOTICE });
      continue;
    }
    nonHostedTargets.push(kitId);

    const declaredCaps = new Set(meta.capabilities);
    const declaredProfiles = new Set(meta.profiles);
    for (const rec of meta.recommendations) {
      if (rec.kit !== kitId) {
        throw new Refusal(
          'IA-CLI-BIND-UNDECLARED',
          `${kitId}: binding for ${rec.key} targets ${rec.kit} rather than ${kitId}`,
          3,
          { path: input.beforeBindings.path },
          `Run "ia doctor${rootFlag}" to inspect declared kit capabilities and profiles.`,
        );
      }
      if (!declaredCaps.has(rec.capability)) {
        throw new Refusal(
          'IA-CLI-BIND-UNDECLARED',
          `${kitId}: capability ${rec.capability} for ${rec.key} is not declared by this kit`,
          3,
          { path: input.beforeBindings.path },
          `Run "ia doctor${rootFlag}" to inspect declared kit capabilities and profiles.`,
        );
      }
      if (rec.profile !== undefined && !declaredProfiles.has(rec.profile)) {
        throw new Refusal(
          'IA-CLI-BIND-UNDECLARED',
          `${kitId}: agent-profile ${rec.profile} for ${rec.key} is not declared by this kit`,
          3,
          { path: input.beforeBindings.path },
          `Run "ia doctor${rootFlag}" to inspect declared kit capabilities and profiles.`,
        );
      }
    }
    if (meta.warning !== null) {
      warnings.push({ kitId, warning: meta.warning });
    }

    for (const rec of meta.recommendations) {
      const existing = Object.hasOwn(nextBindings, rec.key) ? nextBindings[rec.key] : undefined;
      const entryItem: BindingEntry =
        rec.profile !== undefined
          ? { kit: rec.kit, capability: rec.capability, profile: rec.profile }
          : { kit: rec.kit, capability: rec.capability };
      if (existing === undefined) {
        additions.push(rec);
        setDataProp(nextBindings, rec.key, [entryItem]);
        nextSingleKeys.add(rec.key);
        continue;
      }
      if (matchesSingle(existing, rec)) {
        unchanged.push(rec);
        continue;
      }
      if (replaceSet.has(rec.key) && Object.hasOwn(baseDoc.bindings, rec.key)) {
        replacements.push({
          key: rec.key,
          previous: existing.map((item) => cloneEntry(item)),
          proposed: rec,
        });
        setDataProp(nextBindings, rec.key, [entryItem]);
        nextSingleKeys.add(rec.key);
        continue;
      }
      conflicts.push({
        key: rec.key,
        existing: existing.map((item) => cloneEntry(item)),
        proposed: rec,
      });
    }
  }

  const wouldWrite = additions.length > 0 || replacements.length > 0;
  let nextDoc: BindingsDocument | null = null;
  if (wouldWrite) {
    const nextDefaults: Record<string, BindingEntry> = {};
    for (const [k, v] of Object.entries(baseDoc.defaults)) setDataProp(nextDefaults, k, cloneEntry(v));
    const nextExtra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(baseDoc.extraTopLevel)) setDataProp(nextExtra, k, cloneJson(v));
    nextDoc = {
      format: 1,
      bindings: nextBindings,
      singleKeys: nextSingleKeys,
      precedence: [...baseDoc.precedence],
      defaults: nextDefaults,
      hasPrecedence: baseDoc.hasPrecedence,
      hasDefaults: baseDoc.hasDefaults,
      extraTopLevel: nextExtra,
    };
  }

  return {
    targetKits: input.kitIds,
    nonHostedTargets,
    hostedSkipped,
    additions,
    replacements,
    unchanged,
    conflicts,
    warnings,
    nextDoc,
    wouldWrite,
  };
}

function kitInstallInvocation(
  context: Context,
  variant: {
    readonly ids?: readonly string[];
    readonly source?: readonly string[];
    readonly online?: boolean;
  } = {},
): string {
  const { args } = context;
  const rest = variant.ids ?? args.positionals.slice(1);
  const parts = ['ia kit install', ...rest.map(quote)];
  const pkg = args.value('package');
  if (pkg !== undefined) parts.push('--package', quote(pkg));
  const hosted = args.list('hosted');
  const archives = args.list('archive');
  const manifests = args.list('manifest');
  for (let i = 0; i < hosted.length; i += 1) {
    parts.push('--hosted', quote(hosted[i]!));
    if (archives[i] !== undefined) parts.push('--archive', quote(archives[i]!));
    if (manifests[i] !== undefined) parts.push('--manifest', quote(manifests[i]!));
  }
  if (variant.source === undefined) {
    const registry = args.value('registry');
    const catalog = args.value('catalog');
    if (registry !== undefined) parts.push('--registry', quote(registry));
    if (catalog !== undefined) parts.push('--catalog', quote(catalog));
  } else {
    parts.push(...variant.source);
  }
  if (variant.source === undefined && variant.online !== true && args.flag('offline')) parts.push('--offline');
  if (args.flag('bind')) parts.push('--bind');
  for (const replaceKey of args.list('replace')) parts.push('--replace', quote(replaceKey));
  const root = args.value('root');
  if (root !== undefined) parts.push('--root', quote(root));
  return parts.join(' ');
}

function kitInstallReruns(context: Context): Reruns {
  const { args, host } = context;
  const root = args.value('root');
  const rest = args.positionals.slice(1);
  return {
    again: kitInstallInvocation(context),
    online: kitInstallInvocation(context, { online: true }),
    local: kitInstallInvocation(context, { source: ['--catalog', '<file>'] }),
    chosen: args.value('registry') !== undefined ? 'flag' : host.env['IA_REGISTRY'] ? 'variable' : 'map',
    another: kitInstallInvocation(context, { source: ['--registry', '<url|dir>'] }),
    install: kitInstallInvocation(context),
    inspect: `ia inspect${root === undefined ? '' : ` --root ${quote(root)}`}`,
    together: (extra) =>
      kitInstallInvocation(context, {
        ids: [...rest, ...extra.filter((id) => !rest.some((given) => given === id || given.startsWith(`${id}@`)))],
      }),
    update: (id, range) =>
      [
        'ia kit update',
        quote(id),
        ...(range === undefined ? [] : ['--to', quote(range)]),
        ...(root === undefined ? [] : ['--root', quote(root)]),
      ].join(' '),
  };
}

function renderKitInstallOutput(
  view: PlanView,
  bindRequested: boolean,
  bindPlan: MultiKitBindPlan | null,
  bindApplied: boolean,
  caps: Capabilities,
  suppliedRoot?: string,
  advice?: AdviceContext,
): string {
  const base = renderPlan(view, caps, suppliedRoot, advice);
  if (!bindRequested || bindPlan === null) return base;
  const extraBlocks: (readonly string[])[] = [
    ...bindChangeBlocks(
      {
        hosted: false,
        additions: bindPlan.additions,
        replacements: bindPlan.replacements,
        unchanged: bindPlan.unchanged,
        conflicts: bindPlan.conflicts,
        hostedSkipped: bindPlan.hostedSkipped,
        warnings: bindPlan.warnings,
      },
      caps,
    ),
    ...(bindApplied
      ? [
          entry(
            [
              words(
                `Updated .ia/bindings.json (${bindPlan.additions.length} added, ${bindPlan.replacements.length} replaced, ${bindPlan.conflicts.length} ${bindPlan.conflicts.length === 1 ? 'conflict' : 'conflicts'} preserved).`,
              ),
            ],
            { depth: 1, symbol: 'success' },
            caps,
          ),
        ]
      : bindPlan.wouldWrite
        ? [
            entry(
              [[...words('Would also write', null, 0), atom('.ia/bindings.json', 'cyan', 1)]],
              { depth: 1, symbol: 'info' },
              caps,
            ),
          ]
        : []),
  ];
  return `${base}${document(extraBlocks, { leadingBlank: true })}`;
}

function renderKitInstallSummary(
  view: PlanView,
  bindRequested: boolean,
  bindPlan: MultiKitBindPlan | null,
  caps: Capabilities,
): string {
  const base = renderSummary(view, caps);
  if (!bindRequested || bindPlan === null) return base;
  const extra = bindChangeBlocks(
    {
      hosted: false,
      additions: bindPlan.additions,
      replacements: bindPlan.replacements,
      unchanged: bindPlan.unchanged,
      conflicts: bindPlan.conflicts,
      hostedSkipped: bindPlan.hostedSkipped,
      warnings: bindPlan.warnings,
    },
    caps,
  );
  return `${base}${document(extra, { leadingBlank: true })}`;
}

function kitInstallEnvelope(
  view: PlanView,
  bindRequested: boolean,
  bindPlan: MultiKitBindPlan | null,
  bindApplied: boolean,
  bindPath: string | null,
): unknown {
  return {
    version: 1,
    command: 'kit install',
    root: view.root,
    plan: view.plan,
    ...(view.applied === null ? {} : { applied: view.applied }),
    ...(view.refresh.length === 0 ? {} : { refresh: view.refresh, projectionFiles: view.projectionFiles }),
    ...(view.retire.length === 0 ? {} : { retire: view.retire }),
    ...(view.retired.length === 0 ? {} : { retired: view.retired }),
    ...(view.registries.length === 0 ? {} : { registries: view.registries }),
    bind:
      bindRequested && bindPlan !== null
        ? {
            requested: true,
            targetKits: bindPlan.targetKits,
            hostedSkipped: bindPlan.hostedSkipped,
            additions: bindPlan.additions,
            replacements: bindPlan.replacements,
            unchanged: bindPlan.unchanged,
            conflicts: bindPlan.conflicts,
            warnings: bindPlan.warnings,
            wouldWrite: bindPlan.wouldWrite,
            applied: bindApplied,
            path: bindPath,
          }
        : { requested: false },
  };
}

/**
 * Runs `ia kit install [--bind]` with deterministic test seams for pre-install staleness (`beforeInstallApply`),
 * post-install pre-bind concurrency/abort (`afterInstallBeforeBind`), and under-lock bindings write concurrency
 * (`beforeBindingsWrite`).
 */
export async function runKitInstallWithHooks(context: Context, hooks?: KitInstallHooks): Promise<Result> {
  const { args, caps, host, json, command } = context;
  const [action, ...rest] = args.positionals;
  if (action !== 'install') throw new UsageError('Kit action must be install');
  enforceKitActionGrammar(command, 'install', args);

  const suppliedRoot = args.value('root');
  const hostedKits = parseHostedArguments(
    args.list('hosted'),
    args.list('archive'),
    args.list('manifest'),
    suppliedRoot,
  );
  const kitsPackage = args.value('package');
  const bindRequested = args.flag('bind');
  const replaceKeys = args.list('replace');

  if (kitsPackage !== undefined && rest.length > 0) {
    throw new UsageError('Option --package and <id> are mutually exclusive');
  }
  if (hostedKits.length > 0 && rest.length > 0) {
    throw new UsageError('Option --hosted and <id> are mutually exclusive');
  }
  if (kitsPackage === undefined && hostedKits.length === 0 && rest.length === 0) {
    throw new UsageError('Expected <id>[@<range>]..., --package <name>[@<version>], or --hosted <id>@<version>');
  }
  if (replaceKeys.length > 0 && !bindRequested) {
    throw new UsageError('Option --replace on ia kit install requires --bind');
  }

  const root = requireRoot(context);
  const rooted = suppliedRoot !== undefined;

  // Capture BOTH snapshots BEFORE planning or previewing (Decision 4).
  const beforeLock = captureLockSnapshot(root);
  const beforeBindings = captureBindingsSnapshot(root);

  const registry = args.value('registry');
  const catalog = args.value('catalog');
  const offline = args.flag('offline');
  const refresh = registeredProjections(root, 'install');
  if (args.flag('apply')) requireProjectionsClean(root, refresh, rooted);

  const invocation = kitInstallInvocation(context);
  const planned = await collectPlan({
    ...(kitsPackage === undefined ? {} : { package: kitsPackage }),
    ...(hostedKits.length === 0 ? {} : { hosted: hostedKits }),
    npm: npmRunner(host.env),
    env: host.env,
    packageRoot: host.packageRoot,
    signal: host.signal,
    root,
    operation: 'install',
    ids: rest,
    requestsFile: undefined,
    catalog,
    offline,
    to: undefined,
    allowWithdrawn: false,
    planOut: undefined,
    invocation,
    reruns: kitInstallReruns(context),
    rooted,
    refresh,
    choose: hostRegistryChooser(host, root, registry),
    destination: hostDestinations(host, registry),
  });

  const targetKits = targetKitIdsForInstall(planned, rest, kitsPackage, hostedKits);
  const previewBindPlan = bindRequested
    ? planBindingsForKits({
        root,
        lock: planned.plan.lock,
        kitIds: targetKits,
        beforeBindings,
        replaceKeys,
        env: host.env,
        suppliedRoot,
      })
    : null;

  const rendered = (
    view: PlanView,
    bindPlan: MultiKitBindPlan | null,
    bindApplied: boolean,
    bindPath: string | null,
  ) =>
    json
      ? {
          exitCode: 0,
          stdout: JSON.stringify(kitInstallEnvelope(view, bindRequested, bindPlan, bindApplied, bindPath)) + '\n',
          stderr: '',
        }
      : {
          exitCode: 0,
          stdout: renderKitInstallOutput(view, bindRequested, bindPlan, bindApplied, caps, suppliedRoot, host),
          stderr: '',
        };

  host.signal?.throwIfAborted();
  if (!args.flag('apply')) return rendered(planned, previewBindPlan, false, null);

  if (
    !args.flag('yes') &&
    !(await confirm(
      host.interaction,
      renderKitInstallSummary(planned, bindRequested, previewBindPlan, caps),
      CONFIRMATION,
    ))
  ) {
    return { exitCode: 0, stdout: renderDeclined(planned, caps, suppliedRoot, host), stderr: '' };
  }

  host.signal?.throwIfAborted();
  await hooks?.beforeInstallApply?.();
  host.signal?.throwIfAborted();

  // Pre-install stale guard: re-verify BOTH lock AND bindings snapshots before committing ANY write!
  const currentLock = captureLockSnapshot(root);
  if (!sameLockSnapshot(beforeLock, currentLock)) {
    throw new Refusal(
      'IA-DIST-STALE-PLAN',
      'Workspace lock changed after the install plan was prepared; nothing was written',
      3,
      { path: INSTALL_PATHS.lock },
      `Run "${invocation}" to plan against the updated workspace.`,
    );
  }
  const currentBindings = captureBindingsSnapshot(root);
  if (!sameBindingsSnapshot(beforeBindings, currentBindings)) {
    throw new Refusal(
      'IA-CLI-BINDINGS-CHANGED',
      'Workspace .ia/bindings.json changed after the install plan was prepared; nothing was written',
      3,
      { path: '.ia/bindings.json' },
      `Run "${invocation}" to plan against the updated workspace.`,
    );
  }

  // Phase 1: commit lock and active generation.
  const appliedPlan = applyPlan(planned);

  if (!bindRequested) return rendered(appliedPlan, null, false, null);

  // Phase 2: re-plan bindings for newly installed non-hosted member kits against `beforeBindings` and write guardedly.
  const hostedSet = new Set(lockedHostedKits(appliedPlan.plan.lock).map((item) => item.id));
  const nonHostedTargets = targetKits.filter((id) => !hostedSet.has(id));
  const retryKitId = nonHostedTargets[0] ?? targetKits[0] ?? '';
  const retryCommand = [
    'ia',
    'kit',
    'bind',
    quote(retryKitId),
    ...replaceKeys.flatMap((key) => ['--replace', quote(key)]),
    '--apply',
    ...(args.flag('yes') ? ['--yes'] : []),
    ...(suppliedRoot === undefined ? [] : ['--root', quote(suppliedRoot)]),
  ].join(' ');
  const extraUnbound =
    nonHostedTargets.length > 1
      ? ` (${nonHostedTargets.length - 1} additional ${nonHostedTargets.length === 2 ? 'kit remains' : 'kits remain'} unbound: ${nonHostedTargets.slice(1).join(', ')})`
      : '';
  const retryNext = `The installation is applied, but bindings were not written${extraUnbound}. Run "${retryCommand}" to retry binding without overwriting concurrent edits.`;

  try {
    await hooks?.afterInstallBeforeBind?.();
    if (host.signal?.aborted) {
      const abortErr = new Error('Interrupted before writing .ia/bindings.json');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const phase2Plan = planBindingsForKits({
      root,
      lock: appliedPlan.plan.lock,
      kitIds: targetKits,
      beforeBindings,
      replaceKeys,
      env: host.env,
      suppliedRoot,
    });

    if (!phase2Plan.wouldWrite || phase2Plan.nextDoc === null) {
      return rendered(appliedPlan, phase2Plan, false, null);
    }

    if (host.signal?.aborted) {
      const abortErr = new Error('Interrupted before writing .ia/bindings.json');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const writtenPath = writeBindingsGuarded(root, phase2Plan.nextDoc, beforeBindings, {
      beforeWrite: hooks?.beforeBindingsWrite,
    });
    return rendered(appliedPlan, phase2Plan, true, writtenPath);
  } catch (error) {
    const isAborted = host.signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
    const causeCode = isAborted
      ? 'IA-CLI-INTERRUPTED'
      : error instanceof Refusal
        ? error.code
        : codeOf(error, 'IA-CLI-FAILED');
    const causeMessage = error instanceof Error ? error.message : String(error);
    throw new Refusal(
      'IA-CLI-INSTALLED-BUT-UNBOUND',
      `Installed ${targetKits.join(', ')}, but writing .ia/bindings.json did not complete (${causeCode}): ${causeMessage}`,
      3,
      { path: '.ia/bindings.json' },
      retryNext,
      null,
      undefined,
      {
        phase: 'installed-but-unbound',
        installed: {
          generation: appliedPlan.applied?.generation ?? appliedPlan.plan.pointer.generation,
          counter: appliedPlan.applied?.counter ?? appliedPlan.plan.pointer.counter,
          kits: targetKits,
          changes: appliedPlan.plan.changes,
        },
        unbound: nonHostedTargets,
        competingEditPreserved: true,
        causeCode,
        retryCommand,
      },
    );
  }
}

// ---- `ia kit update` -----------------------------------------------------------------------------------------------

function kitUpdateInvocation(
  context: Context,
  unitId: string,
  variant: {
    readonly source?: readonly string[];
    readonly online?: boolean;
    readonly to?: string;
  } = {},
): string {
  const { args } = context;
  const parts = ['ia kit update', ...(unitId === '' ? [] : [quote(unitId)])];
  const pkg = args.value('package');
  if (pkg !== undefined) parts.push('--package', quote(pkg));
  const to = variant.to ?? args.value('to');
  if (to !== undefined) parts.push('--to', quote(to));
  if (variant.source === undefined) {
    const registry = args.value('registry');
    const catalog = args.value('catalog');
    if (registry !== undefined) parts.push('--registry', quote(registry));
    if (catalog !== undefined) parts.push('--catalog', quote(catalog));
  } else {
    parts.push(...variant.source);
  }
  if (variant.source === undefined && variant.online !== true && args.flag('offline')) parts.push('--offline');
  const root = args.value('root');
  if (root !== undefined) parts.push('--root', quote(root));
  return parts.join(' ');
}

function kitUpdateReruns(context: Context, unitId: string): Reruns {
  const { args, host } = context;
  const root = args.value('root');
  const to = args.value('to');
  const rootFlag = rootSuffix(root);
  return {
    again: kitUpdateInvocation(context, unitId),
    online: kitUpdateInvocation(context, unitId, { online: true }),
    local: kitUpdateInvocation(context, unitId, { source: ['--catalog', '<file>'] }),
    chosen: args.value('registry') !== undefined ? 'flag' : host.env['IA_REGISTRY'] ? 'variable' : 'map',
    another: kitUpdateInvocation(context, unitId, { source: ['--registry', '<url|dir>'] }),
    install: `ia kit install ${quote(to === undefined ? unitId : `${unitId}@${to}`)}${rootFlag}`,
    inspect: `ia inspect${rootFlag}`,
    update: (id, range) => kitUpdateInvocation(context, id, ...(range === undefined ? [] : [{ to: range }])),
  };
}

function readExistingLockOrNull(root: string): DistributionLock | null {
  if (!existsSync(join(root, INSTALL_PATHS.lock))) return null;
  try {
    return readWorkspaceLock({ root });
  } catch {
    return null;
  }
}

async function runKitUpdate(context: Context, rest: readonly string[]): Promise<Result> {
  const { args, caps, host, json } = context;
  const suppliedRoot = args.value('root');
  const rootFlag = rootSuffix(suppliedRoot);
  const pkgFlag = args.value('package');
  const to = args.value('to');

  if (pkgFlag !== undefined && rest.length > 1) {
    throw new UsageError(`Unexpected argument ${rest[1]}`);
  }
  if (pkgFlag === undefined && rest.length !== 1) {
    throw new UsageError(rest.length === 0 ? 'Expected <unit-id>' : `Unexpected argument ${rest[1]}`);
  }

  const root = requireRoot(context);
  const rooted = suppliedRoot !== undefined;
  const lock = readExistingLockOrNull(root);
  const intact = lock !== null ? intactCollections(root) : { collections: [], unknown: [], named: [], problems: [] };

  let unitId = rest[0] ?? '';
  let unitKind: KitUnitKind = 'release';
  let effectivePackage: string | undefined;
  let effectiveOperation: 'install' | 'update' = 'update';
  let effectiveIds: readonly string[] = [unitId];

  if (pkgFlag !== undefined) {
    const parsedPkg = packageSpec(pkgFlag, `ia kit update --package <name>@<version>${rootFlag}`);
    if (unitId !== '' && unitId !== parsedPkg.name) {
      throw new UsageError(`Unit id ${unitId} does not match --package ${parsedPkg.name}`);
    }
    unitId = parsedPkg.name;
    unitKind = 'package';
    effectivePackage = to !== undefined && !pkgFlag.slice(1).includes('@') ? `${pkgFlag}@${to}` : pkgFlag;
    const isInstalledPkg = (lock?.entries ?? []).some(
      (item): item is PackageEntry => item.kind === 'package' && item.name === unitId,
    );
    if (!isInstalledPkg) {
      throw new Refusal(
        'IA-DIST-INPUT-INVALID',
        `Package ${unitId} is not installed in this workspace`,
        3,
        { path: INSTALL_PATHS.lock },
        `Run "ia kit install --package ${quote(effectivePackage)}${rootFlag}" first.`,
      );
    }
    effectiveOperation = 'install';
    effectiveIds = [];
  } else if (lock !== null && (lock.entries ?? []).some((item) => item.kind === 'package' && item.name === unitId)) {
    unitKind = 'package';
    effectivePackage = to !== undefined ? `${unitId}@${to}` : unitId;
    effectiveOperation = 'install';
    effectiveIds = [];
  } else if (lock !== null && lockedHostedKits(lock).some((item) => item.id === unitId)) {
    const hosted = lockedHostedKits(lock).find((item) => item.id === unitId)!;
    let targetVersion = '<version>';
    if (to !== undefined) {
      try {
        exactVersion(to);
        targetVersion = to;
      } catch {
        targetVersion = '<version>';
      }
    }
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      `${unitId} (${hosted.version}) is pinned as a hosted kit entry rather than a registry request; replace its pin with exact version and digests`,
      3,
      { path: INSTALL_PATHS.lock },
      `Run "ia kit install --hosted ${quote(`${unitId}@${targetVersion}`)} --archive <sha256> --manifest <sha256>${rootFlag}" to replace the hosted kit pin.`,
    );
  } else if (intact.unknown.some((row) => row.id === unitId)) {
    throw new Refusal(
      'IA-DIST-COLLECTION-UNKNOWN',
      `Collection ${unitId} has an unknown identity; restore collection identity before updating`,
      3,
      { path: KIT_COLLECTIONS },
      `Run "ia kit install ${quote(unitId)}${rootFlag}" to restore collection identity.`,
    );
  } else if (intact.collections.some((row) => row.id === unitId)) {
    unitKind = 'collection';
    effectiveOperation = 'install';
    effectiveIds = [to !== undefined ? `${unitId}@${to}` : unitId];
  } else {
    unitKind = 'release';
    effectiveOperation = 'update';
    effectiveIds = [unitId];
  }

  const registry = args.value('registry');
  const catalog = args.value('catalog');
  const offline = args.flag('offline');
  const refresh = registeredProjections(root, 'update');
  if (args.flag('apply')) requireProjectionsClean(root, refresh, rooted);

  const invocation = kitUpdateInvocation(context, unitId);
  const planned = await collectPlan({
    ...(effectivePackage === undefined ? {} : { package: effectivePackage }),
    npm: npmRunner(host.env),
    env: host.env,
    packageRoot: host.packageRoot,
    signal: host.signal,
    root,
    operation: effectiveOperation,
    ids: effectiveIds,
    requestsFile: undefined,
    catalog,
    offline,
    to: effectiveOperation === 'update' ? to : undefined,
    allowWithdrawn: false,
    planOut: undefined,
    invocation,
    reruns: kitUpdateReruns(context, unitId),
    rooted,
    refresh,
    choose: hostRegistryChooser(host, root, registry),
    destination: hostDestinations(host, registry),
  });

  const render = (view: PlanView): Result =>
    json
      ? {
          exitCode: 0,
          stdout:
            JSON.stringify({
              version: 1,
              command: 'kit update',
              unitId,
              unitKind,
              root: view.root,
              plan: view.plan,
              ...(view.applied === null ? {} : { applied: view.applied }),
              ...(view.refresh.length === 0 ? {} : { refresh: view.refresh, projectionFiles: view.projectionFiles }),
              ...(view.retire.length === 0 ? {} : { retire: view.retire }),
              ...(view.retired.length === 0 ? {} : { retired: view.retired }),
              ...(view.registries.length === 0 ? {} : { registries: view.registries }),
            }) + '\n',
          stderr: '',
        }
      : { exitCode: 0, stdout: renderPlan(view, caps, suppliedRoot, host), stderr: '' };

  host.signal?.throwIfAborted();
  if (!args.flag('apply')) return render(planned);
  if (!args.flag('yes') && !(await confirm(host.interaction, renderSummary(planned, caps), CONFIRMATION))) {
    return { exitCode: 0, stdout: renderDeclined(planned, caps, suppliedRoot, host), stderr: '' };
  }
  host.signal?.throwIfAborted();
  return render(applyPlan(planned));
}

// ---- `ia kit remove` -----------------------------------------------------------------------------------------------

interface KitRemoveView {
  readonly root: string;
  readonly removal: UnitRemovalPlan;
  readonly planView: PlanView;
}

function renderRemovalDetailBlocks(removal: UnitRemovalPlan, caps: Capabilities): readonly (readonly string[])[] {
  const clean = (value: string): string => cleanText(value, caps.ascii);
  const blocks: (readonly string[])[] = [
    [
      sectionLabel('Unit removal', caps),
      ...fieldRows(
        [
          { symbol: 'removed', label: 'unit', value: words(`${clean(removal.id)} (${removal.kind})`) },
          {
            symbol: removal.removedMembers.length > 0 ? 'removed' : 'info',
            label: 'removed',
            value: words(
              removal.removedMembers.length > 0
                ? removal.removedMembers.map(clean).join(', ')
                : 'none (all members preserved)',
            ),
          },
          ...(removal.preservedDirect.length > 0
            ? [
                {
                  symbol: 'info' as const,
                  label: 'preserved direct',
                  value: words(removal.preservedDirect.map(clean).join(', ')),
                },
              ]
            : []),
          ...(removal.preservedShared.length > 0
            ? [
                {
                  symbol: 'info' as const,
                  label: 'preserved shared',
                  value: words(removal.preservedShared.map(clean).join(', ')),
                },
              ]
            : []),
        ],
        { depth: 1 },
        caps,
      ),
    ],
  ];
  return blocks;
}

function renderKitRemove(
  view: KitRemoveView,
  caps: Capabilities,
  suppliedRoot?: string,
  advice?: AdviceContext,
): string {
  const base = renderPlan(view.planView, caps, suppliedRoot, advice);
  const details = document(renderRemovalDetailBlocks(view.removal, caps), { leadingBlank: true });
  return `${details}${base}`;
}

function renderKitRemoveSummary(view: KitRemoveView, caps: Capabilities): string {
  const details = document(renderRemovalDetailBlocks(view.removal, caps), { leadingBlank: true });
  const base = renderSummary(view.planView, caps);
  return `${details}${base}`;
}

function kitRemoveEnvelope(view: KitRemoveView): unknown {
  const { removal, planView } = view;
  return {
    version: 1,
    command: 'kit remove',
    root: view.root,
    unitId: removal.id,
    unitKind: removal.kind,
    removedMembers: removal.removedMembers,
    preservedDirect: removal.preservedDirect,
    preservedShared: removal.preservedShared,
    writesCollections: removal.writesCollections,
    plan: planView.plan,
    ...(planView.applied === null ? {} : { applied: planView.applied }),
    ...(planView.refresh.length === 0 ? {} : { refresh: planView.refresh, projectionFiles: planView.projectionFiles }),
    ...(planView.retire.length === 0 ? {} : { retire: planView.retire }),
    ...(planView.retired.length === 0 ? {} : { retired: planView.retired }),
  };
}

async function runKitRemove(context: Context, rest: readonly string[]): Promise<Result> {
  const { args, caps, host, json } = context;
  if (rest.length !== 1) {
    throw new UsageError(rest.length === 0 ? 'Expected <unit-id>' : `Unexpected argument ${rest[1]}`);
  }
  const unitId = rest[0]!;
  const suppliedRoot = args.value('root');
  const root = requireRoot(context);
  const rooted = suppliedRoot !== undefined;

  const refresh = registeredProjections(root, 'remove');
  if (args.flag('apply')) requireProjectionsClean(root, refresh, rooted);

  // Fails closed on `unknownCollections` with IA-DIST-COLLECTION-UNKNOWN.
  const removal = planUnitRemoval(root, unitId, { rooted });

  let previousLock: DistributionLock | undefined;
  try {
    previousLock = readInstalledState({ root }).lock;
  } catch {
    previousLock = readExistingLockOrNull(root) ?? undefined;
  }

  const installPlan = planInstallation(root, removal.lock, 'remove');
  const { projectionFiles, retire } = projectionPlanInfo(root, refresh);
  const invocation = `ia kit remove ${quote(unitId)}${rootSuffix(suppliedRoot)}`;
  const planView: PlanView = {
    operation: 'remove',
    root,
    plan: installPlan,
    rows: changeRows(installPlan, previousLock),
    applied: null,
    withdrawn: [],
    unchecked: [],
    registries: [],
    invocation,
    planOut: null,
    refresh,
    projectionFiles,
    retire,
    retired: [],
    rooted,
    collections: [],
    direct: [],
    writesCollections: removal.writesCollections,
  };
  const view: KitRemoveView = { root, removal, planView };

  const render = (current: KitRemoveView): Result =>
    json
      ? { exitCode: 0, stdout: JSON.stringify(kitRemoveEnvelope(current)) + '\n', stderr: '' }
      : { exitCode: 0, stdout: renderKitRemove(current, caps, suppliedRoot, host), stderr: '' };

  host.signal?.throwIfAborted();
  if (!args.flag('apply')) return render(view);

  if (
    !args.flag('yes') &&
    !(await confirm(host.interaction, renderKitRemoveSummary(view, caps), 'Remove this kit unit? [y/N] '))
  ) {
    return { exitCode: 0, stdout: renderDeclined(planView, caps, suppliedRoot, host), stderr: '' };
  }

  host.signal?.throwIfAborted();
  const applied = applyInstallation(installPlan, {}) as Applied;
  if (removal.writesCollections) {
    writeKitCollections(
      root,
      removal.nextCollections === null ? null : serializeKitCollections(removal.nextCollections),
    );
  }
  const retired = refreshHostProjections(root, refresh);
  return render({
    ...view,
    planView: {
      ...planView,
      applied,
      retired,
    },
  });
}

// ---- Bare `ia kit` interactive picker ------------------------------------------------------------------------------

export type KitPromptSelect = <T>(options: SelectPromptOptions<T>) => Promise<T | null>;

export interface RunKitOptions {
  readonly select?: KitPromptSelect | undefined;
  readonly installHooks?: KitInstallHooks | undefined;
  readonly bindHooks?: KitBindWriteHooks | undefined;
}

type KitPickerTarget =
  | { readonly kind: 'unit'; readonly unit: KitUnitRow }
  | { readonly kind: 'catalog'; readonly item: KitCatalogRow };

function cancelledKitResult(caps: Capabilities): Result {
  return {
    exitCode: 0,
    stdout: document([entry([words('Cancelled. Nothing was changed.')], { depth: 0, symbol: 'info' }, caps)], {
      leadingBlank: true,
    }),
    stderr: '',
  };
}

/**
 * Interactive kit & action picker for bare `ia kit` on an eligible TTY. Presents installed units and catalog entries
 * on stderr, scopes follow-up actions to the selected entry, and routes mutating actions through standard preview +
 * fresh `y`/`yes` confirmation (never silently writing).
 */
export async function runInteractiveKit(context: Context, select: KitPromptSelect = selectPrompt): Promise<Result> {
  const { args, caps, host } = context;
  const root = optionalKitRoot(context);
  const view = collectKitsView({ root, env: host.env, cwd: host.cwd });
  const dash = caps.ascii ? ' - ' : ' — ';
  const clean = (value: string): string => cleanText(value, caps.ascii);

  const items = [
    ...view.units.map((unit) => ({
      value: { kind: 'unit', unit } as KitPickerTarget,
      label: clean(`${unit.id}@${unit.version}`),
      hint: clean(`[${unit.kind}] ${unit.summary}`),
      badge: 'installed',
      ...(unit.actions.length === 0 ? { disabled: 'no actions available' } : {}),
    })),
    ...view.catalog
      .filter((item) => !item.installed)
      .map((item) => ({
        value: { kind: 'catalog', item } as KitPickerTarget,
        label: clean(item.version !== null ? `${item.id}@${item.version}` : item.id),
        hint: clean(`[${item.origin}] ${item.summary}`),
        badge: item.kind,
        ...(item.actions.length === 0 ? { disabled: 'open a workspace to install' } : {}),
      })),
  ];

  if (items.length === 0 || items.every((item) => 'disabled' in item && item.disabled !== undefined)) {
    return {
      exitCode: 0,
      stdout: renderKitList(view, caps),
      stderr: '',
    };
  }

  const targetChoice = await select<KitPickerTarget>({
    title: 'Select a kit',
    subtitle:
      view.root === null
        ? `No workspace open${dash}open a workspace to install or manage kits`
        : `Workspace: ${clean(view.root)}`,
    items,
    caps,
    env: host.env,
    write: host.interaction.write,
    signal: host.signal,
  });
  if (targetChoice === null) {
    host.signal?.throwIfAborted();
    return cancelledKitResult(caps);
  }

  const targetLabel =
    targetChoice.kind === 'unit'
      ? clean(`${targetChoice.unit.id}@${targetChoice.unit.version}`)
      : clean(targetChoice.item.title || targetChoice.item.id);
  const targetActions: readonly KitAction[] =
    targetChoice.kind === 'unit' ? targetChoice.unit.actions : targetChoice.item.actions;

  const actionChoice = await select<KitAction>({
    title: `${targetLabel}${dash}select an action`,
    items: targetActions.map((action) => ({
      value: action,
      label: clean(action.title),
      hint: clean(action.steps[0] !== undefined ? displayFix(action.steps[0]) : action.explain),
      ...(action.recommended ? { badge: 'recommended' } : {}),
    })),
    caps,
    env: host.env,
    write: host.interaction.write,
    signal: host.signal,
  });
  if (actionChoice === null) {
    host.signal?.throwIfAborted();
    return cancelledKitResult(caps);
  }

  const step = actionChoice.steps[0];
  if (step === undefined || step.program !== 'ia' || step.argv[0] !== 'kit') {
    return cancelledKitResult(caps);
  }

  const childRest = [...step.argv.slice(1)];
  const isReadOnlyCheck = childRest[0] === 'check' || childRest[0] === 'list';
  if (!isReadOnlyCheck && !childRest.includes('--apply')) {
    childRest.push('--apply');
  }
  const suppliedRoot = args.value('root');
  if (!isReadOnlyCheck && suppliedRoot !== undefined && !childRest.includes('--root')) {
    childRest.push('--root', suppliedRoot);
  }
  if (args.flag('color')) childRest.push('--color');
  if (args.flag('no-color')) childRest.push('--no-color');
  if (args.flag('ascii')) childRest.push('--ascii');
  if (args.flag('quiet')) childRest.push('--quiet');

  const kitCommand = findCommand('kit')!;
  const kitArgs = parseArguments(childRest, kitCommand.grammar);
  return runKit({ ...context, command: kitCommand, args: kitArgs, json: false });
}

// ---- Main `ia kit` entry point -------------------------------------------------------------------------------------

export async function runKit(context: Context, options?: RunKitOptions): Promise<Result> {
  const { args, host, json, command } = context;
  const [action, ...rest] = args.positionals;

  if (action === undefined) {
    const disallowed = firstKitActionFlag(args, command);
    if (disallowed !== null) {
      throw new UsageError(
        `Specify a kit action before ${disallowed}; ia kit takes check, list, install, bind, update or remove`,
      );
    }
    if (
      !canPromptInteractively({
        stdinTTY: host.interaction.interactive,
        stdoutTTY: host.stdout.isTTY,
        env: host.env,
        json,
      })
    ) {
      throw new UsageError('Kit action must be check, list, install, bind, update or remove');
    }
    return runInteractiveKit(context, options?.select ?? selectPrompt);
  }

  if (!ACTIONS.includes(action as KitVerbAction)) {
    throw new UsageError('Kit action must be check, list, install, bind, update or remove');
  }
  const verb = action as KitVerbAction;
  enforceKitActionGrammar(command, verb, args);

  switch (verb) {
    case 'check':
      return runKitCheck(context, rest);
    case 'list':
      if (rest.length > 0) throw new UsageError(`Unexpected argument ${rest[0]}`);
      return runKitList(context);
    case 'bind':
      return runKitBindWithHooks(context, options?.bindHooks);
    case 'install':
      return runKitInstallWithHooks(context, options?.installHooks);
    case 'update':
      return runKitUpdate(context, rest);
    case 'remove':
      return runKitRemove(context, rest);
  }
}
