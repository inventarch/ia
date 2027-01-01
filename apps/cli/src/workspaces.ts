/**
 * `ia workspaces list | add | find | remove | registered | register | unregister`: docs/specs/consumer-cli-contract/README.md
 * §2.16. Manages two strictly separate user-state lists in the IA home:
 * - `list | add | find | remove` operate only on `tracked-workspaces.json` (tracked.ts); tracking admits nothing to the door.
 * - `registered | register | unregister` operate only on `workspace-locations.json` (runtime registry.ts), the explicit
 *   MCP door and intent-resolver trust registry. Both `register` and `unregister` confirm before writing unless `--yes`.
 * Neither set of actions ever reads or writes the other file.
 */
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { unaliased, within } from '@inventarch/db/internal/paths';
import {
  MethodError,
  REGISTRY_FORMAT,
  readRegistry,
  registerWorkspace,
  registryPath,
  remoteVolume,
  sameWorkspace,
  unregisterWorkspaceDetailed,
  workspaceKey,
} from '@inventarch/runtime/method';
import type { RegisteredWorkspace, WorkspaceRegistry } from '@inventarch/runtime/method';
import { UsageError } from './args.js';
import { findCommand, ownedOptions } from './commands.js';
import { clusterWidth, graphemes, stringWidth } from './console/width.js';
import type { Context, Result } from './consumer.js';
import { confirm, discoverRoot, iaHomeOf, Refusal } from './consumer.js';
import { homeSrcRemedy } from './home-remedy.js';
import { withRegistryLock } from './registry-lock.js';
import type { Capabilities, StatusSymbol, Token } from './render.js';
import {
  atom,
  document,
  entry,
  quote,
  remedyWords,
  sectionLabel,
  statusSymbol,
  style,
  terminalSafe,
  terminalText,
  words,
} from './render.js';
import type { TrackedState, TrackedWorkspace } from './tracked.js';
import {
  checkTrackId,
  defaultTrackId,
  clashRemedy,
  commandPath,
  FIND_DEPTH,
  findWorkspaces,
  idClashes,
  idTaken,
  PATH_OMITTED,
  readTracked,
  sameRoot,
  trackedRow,
  trackedState,
  trackWorkspace,
  trackWorkspaces,
  untrackWorkspace,
} from './tracked.js';

const ACTIONS = ['list', 'add', 'find', 'remove', 'registered', 'register', 'unregister'] as const;
type Action = (typeof ACTIONS)[number];
/**
 * The options only specific actions read; any other action refuses them as usage rather than ignoring them. Read from
 * the command spec's `actions`, the table a fix's flow reads too (fix.ts).
 */
export const OWNED = ownedOptions(findCommand('workspaces')!) as Readonly<Record<string, readonly Action[]>>;

/** A row as `--json` prints it: `label` is null rather than absent, so every row has one shape. */
const shown = (row: TrackedWorkspace | RegisteredWorkspace) => ({
  id: row.id,
  root: row.root,
  label: row.label ?? null,
  added: row.added,
});
const withState = (row: TrackedWorkspace | RegisteredWorkspace) => ({ ...shown(row), state: trackedState(row) });
const json = (value: object): Result => ({
  exitCode: 0,
  stdout: JSON.stringify({ version: 1, ...value }) + '\n',
  stderr: '',
});
const human = (blocks: readonly (readonly string[])[]): Result => ({
  exitCode: 0,
  stdout: document(blocks, { leadingBlank: true }),
  stderr: '',
});

const ROOT_MIN = 20,
  ID_MIN = 8;
const markOf = (ascii: boolean): string => (ascii ? '...' : '…');
/** The clusters of `text` that fit in `width` columns, from its start; a cluster is kept whole or dropped. */
function leading(text: string, width: number): string {
  let used = 0,
    out = '';
  for (const cluster of graphemes(text)) {
    used += clusterWidth(cluster);
    if (used > width) break;
    out += cluster;
  }
  return out;
}
/** The clusters of `text` that fit in `width` columns, from its end; a cluster is kept whole or dropped. */
function trailing(text: string, width: number): string {
  let used = 0,
    out = '';
  for (const cluster of [...graphemes(text)].reverse()) {
    used += clusterWidth(cluster);
    if (used > width) break;
    out = cluster + out;
  }
  return out;
}
/** `text` followed by the spaces that fill `width` columns. */
const fill = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - stringWidth(text)));
/**
 * Shortened in the middle, so both the volume and the folder name stay readable. Never wider than `width`: below room
 * for the mark and a character either side, the text is cut at the width instead.
 */
function middle(text: string, width: number, ascii: boolean): string {
  if (stringWidth(text) <= width) return text;
  const mark = markOf(ascii);
  if (width < mark.length + 2) return leading(text, width);
  const keep = width - mark.length;
  return leading(text, Math.ceil(keep / 2)) + mark + trailing(text, Math.floor(keep / 2));
}
/** Shortened at the end, for a word whose start is what identifies it; never wider than `width`. */
function head(text: string, width: number, ascii: boolean): string {
  if (stringWidth(text) <= width) return text;
  const mark = markOf(ascii);
  return width < mark.length + 1 ? leading(text, width) : leading(text, width - mark.length) + mark;
}
/** `clash`: a found workspace `find --apply` would refuse, as its id is tracked already or another found one takes it. */
type Row = { readonly id: string; readonly state: TrackedState | 'tracked' | 'new' | 'clash'; readonly root: string };
const SYMBOLS = {
  present: 'success',
  missing: 'warning',
  unreadable: 'warning',
  tracked: 'success',
  new: 'added',
  clash: 'warning',
} as const;
/**
 * `id  state  root`, two spaces apart, measured in display columns. The id and the root share the width the state leaves:
 * the root keeps at least 20 columns (or its whole width when narrower) and the id, shortened in the middle, at most what
 * remains, so a long id never pushes a row past the terminal. Where even those minimums do not fit, the rows are stacked
 * instead.
 */
export function table(rows: readonly Row[], caps: Capabilities): readonly string[] {
  const symbolWidth = Math.max(...rows.map((row) => statusSymbol(SYMBOLS[row.state], caps.ascii).width));
  const stateWidth = symbolWidth + 1 + Math.max(...rows.map((row) => row.state.length));
  const idBudget = Math.max(caps.width - (2 + 2 + stateWidth + 2 + ROOT_MIN), ID_MIN),
    idWidth = Math.min(Math.max(2, ...rows.map((row) => stringWidth(row.id))), idBudget);
  const rootNeed = Math.min(ROOT_MIN, Math.max(...rows.map((row) => stringWidth(row.root))));
  if (2 + idWidth + 2 + stateWidth + 2 + rootNeed > caps.width) return stacked(rows, caps);
  const rootWidth = Math.max(caps.width - (2 + idWidth + 2 + stateWidth + 2), ROOT_MIN);
  const header = style(`  ${'id'.padEnd(idWidth)}  ${'state'.padEnd(stateWidth)}  root`, 'dim', caps.color);
  return [
    header,
    ...rows.map((row) => {
      const symbol = statusSymbol(SYMBOLS[row.state], caps.ascii);
      const state = style(symbol.text, symbol.role, caps.color) + ` ${row.state}`.padEnd(stateWidth - symbol.width);
      return `  ${fill(middle(row.id, idWidth, caps.ascii), idWidth)}  ${state}  ${middle(row.root, rootWidth, caps.ascii)}`;
    }),
  ];
}
/**
 * One block per row, a blank line apart: the id, then the root and the state indented below it. Every line keeps to
 * the width, down to one column. The indents (2, then 4) give way first, so the widest state line stays whole while it
 * can; below that the state word is shortened at its end after the symbol, and without room for the symbol it stands
 * alone. The id and the root are shortened in the middle.
 */
export function stacked(rows: readonly Row[], caps: Capabilities): readonly string[] {
  const { width, ascii } = caps;
  const symbols = rows.map((row) => statusSymbol(SYMBOLS[row.state], ascii));
  const stateWidth = Math.max(...rows.map((row, index) => symbols[index]!.width + 1 + row.state.length));
  const inner = Math.max(Math.min(4, width - stateWidth), 0),
    outer = inner >= 4 ? 2 : 0;
  const state = (row: Row, symbol: StatusSymbol): string => {
    const budget = width - inner;
    if (budget >= symbol.width + 2)
      return `${style(symbol.text, symbol.role, caps.color)} ${head(row.state, budget - symbol.width - 1, ascii)}`;
    return style(head(row.state, budget, ascii), symbol.role, caps.color);
  };
  return rows.flatMap((row, index) => [
    ...(index === 0 ? [] : ['']),
    ' '.repeat(outer) + middle(row.id, width - outer, ascii),
    ' '.repeat(inner) + middle(row.root, width - inner, ascii),
    ' '.repeat(inner) + state(row, symbols[index]!),
  ]);
}
const line = (tokens: readonly Token[], symbol: 'success' | 'info' | 'warning', caps: Capabilities) =>
  entry([tokens], { depth: 0, symbol }, caps);

function list(context: Context, home: string): Result {
  const rows = readTracked(home).map(withState);
  if (context.json) return json({ workspaces: rows });
  const { caps } = context;
  if (rows.length === 0)
    return human([
      line(
        [
          ...words('No workspaces tracked. Add one with:'),
          atom('ia workspaces add <directory>,'),
          ...words('or find them with:'),
          atom('ia workspaces find <folder>'),
        ],
        'info',
        caps,
      ),
    ]);
  return human([
    [sectionLabel('Tracked workspaces', caps), ...table(terminalSafe(rows), caps)],
    line(words(listSummary(rows)), rows.every((row) => row.state === 'present') ? 'success' : 'warning', caps),
  ]);
}
/** `list` / `registered`'s closing count: present, missing or unreadable (named only when seen). */
export function listSummary(rows: readonly { readonly state: TrackedState }[], noun = 'tracked'): string {
  const count = (state: TrackedState): number => rows.filter((row) => row.state === state).length;
  const unreadable = count('unreadable');
  return `${rows.length} ${noun}: ${count('present')} present, ${count('missing')} missing${unreadable === 0 ? '' : `, ${unreadable} unreadable`}.`;
}

async function add(context: Context, home: string, directory: string | undefined): Promise<Result> {
  const { args, host, caps } = context;
  const root = directory === undefined ? discoverRoot(host.cwd, home) : resolve(host.cwd, directory);
  if (root === undefined)
    throw new Refusal(
      'IA-DB-ROOT-INVALID',
      `No workspace (.ia/src) holds ${host.cwd}`,
      3,
      null,
      'Run "ia workspaces add <directory>" naming the workspace to track.',
    );
  const { status, row: tracked } = await trackWorkspace(
    home,
    { root, id: args.value('id'), label: args.value('label') },
    new Date(),
    { signal: host.signal },
  );
  if (context.json) return json({ status, workspace: withState(tracked) });
  const row = terminalSafe(tracked);
  return human([
    status === 'added'
      ? line([...words(`Tracked ${row.id} at`), atom(`${row.root}.`)], 'success', caps)
      : line([atom(row.root, null, 0), ...words(`is already tracked as ${row.id}.`)], 'info', caps),
  ]);
}

async function find(context: Context, home: string, folder: string): Promise<Result> {
  const { args, host, caps } = context;
  const depth = args.integer('depth', FIND_DEPTH);
  const given = resolve(host.cwd, folder);
  const roots = findWorkspaces(given, { depth, iaHome: home });
  // The folder as the walk read it, at its real path, or as given when it is a link the walk does not follow;
  // findWorkspaces has refused one that is not a directory.
  const walked = lstatSync(given).isSymbolicLink() ? given : realpathSync(given);
  const tracked = readTracked(home);
  const found = roots.map((root) => {
    const row = trackedRow(tracked, root);
    return { root, tracked: row !== undefined, id: row?.id ?? defaultTrackId(root) };
  });
  const untracked = found.filter((row) => !row.tracked);
  // The roots --apply would refuse for their id; --apply refuses the first before it asks.
  const clashes = idClashes(tracked, untracked);
  const clashing = new Set(clashes.flatMap((clash) => (clash.queued ? [clash.root, clash.other] : [clash.root])));
  if (args.flag('apply') && clashes.length > 0) throw idTaken(home, clashes[0]!);
  let applied = false,
    added: readonly TrackedWorkspace[] = [];
  if (args.flag('apply')) {
    const summary = document([
      [
        sectionLabel('Track', caps),
        ...untracked.flatMap((row) =>
          line([atom(terminalText(row.id), null, 0), atom(terminalText(row.root), null, 2)], 'info', caps),
        ),
      ],
    ]);
    applied =
      untracked.length === 0 ||
      args.flag('yes') ||
      (await confirm(host.interaction, summary, 'Track these workspaces? [y/N] '));
    if (applied)
      added = await trackWorkspaces(
        home,
        untracked.map((row) => row.root),
        new Date(),
        { signal: host.signal },
      );
  }
  if (context.json) return json({ folder: walked, found, applied, added: added.map((row) => row.id) });
  if (found.length === 0)
    return human([
      line(
        [...words('No workspaces found under'), atom(terminalText(walked)), ...words(`to depth ${depth}.`)],
        'info',
        caps,
      ),
    ]);
  const now = new Set(added.map((row) => row.id));
  const rows = found.map(
    (row) =>
      ({
        id: terminalText(row.id),
        root: terminalText(row.root),
        state: row.tracked || now.has(row.id) ? 'tracked' : clashing.has(row.root) ? 'clash' : 'new',
      }) as const,
  );
  const pending = rows.filter((row) => row.state !== 'tracked').length,
    folderPath = commandPath(walked);
  return human([
    [
      sectionLabel(`Workspaces under ${middle(terminalText(walked), caps.width - 17, caps.ascii)}`, caps),
      ...table(rows, caps),
    ],
    ...clashes.map((clash) => {
      const remedy = clashRemedy(clash),
        shownClash = terminalSafe(clash);
      return line(
        [
          ...(clash.queued
            ? [
                ...words(`Two found workspaces would both take the id ${shownClash.id}:`),
                atom(shownClash.other),
                ...words('and'),
                atom(`${shownClash.root}.`),
              ]
            : [
                ...words(`The id ${shownClash.id} is already tracked for`),
                atom(`${shownClash.other},`),
                ...words('so'),
                atom(shownClash.root),
                ...words('needs another id.'),
              ]),
          ...words(remedy.before),
          atom(`"${remedy.command}"`),
          ...words(remedy.after),
        ],
        'warning',
        caps,
      );
    }),
    added.length > 0
      ? line(words(`Tracked ${added.length} of ${found.length} found.`), 'success', caps)
      : pending === 0
        ? line(words(`All ${found.length} found are tracked.`), 'success', caps)
        : clashes.length > 0
          ? line(
              words(`${pending} of ${found.length} found ${pending === 1 ? 'is' : 'are'} not tracked.`),
              'info',
              caps,
            )
          : line(
              [
                ...words(`${pending} of ${found.length} found ${pending === 1 ? 'is' : 'are'} not tracked.`),
                ...(folderPath !== undefined
                  ? [...words('Track them with'), atom(`"ia workspaces find ${folderPath} --apply".`)]
                  : [
                      ...words('From that folder, run'),
                      atom('"ia workspaces find . --apply"'),
                      ...words(`to track them; ${PATH_OMITTED}.`),
                    ]),
              ],
              'info',
              caps,
            ),
  ]);
}

async function remove(context: Context, home: string, target: string): Promise<Result> {
  const removed = await untrackWorkspace(home, target, context.host.cwd, { signal: context.host.signal });
  if (context.json) return json({ removed: shown(removed) });
  const shownRemoved = terminalSafe(removed);
  return human([
    line(
      [
        ...words(`Untracked ${shownRemoved.id}`),
        atom(`(${shownRemoved.root}).`),
        ...words('Nothing on disk was changed.'),
      ],
      'success',
      context.caps,
    ),
  ]);
}

function readDoorRegistryFull(home: string): WorkspaceRegistry {
  try {
    return readRegistry(home);
  } catch (error) {
    if (error instanceof MethodError && error.code === 'IA-CORE-REGISTRY') {
      const path = registryPath(home);
      throw new Refusal(
        'IA-CORE-REGISTRY',
        error.message,
        3,
        { path },
        `Fix or delete ${path}, then run "ia workspaces registered".`,
      );
    }
    throw error;
  }
}

function readDoorRegistry(home: string): readonly RegisteredWorkspace[] {
  return readDoorRegistryFull(home).workspaces;
}

function doorRowState(row: RegisteredWorkspace, requireRealRoot: boolean): TrackedState {
  const base = trackedState(row);
  if (base !== 'present' || !requireRealRoot) return base;
  try {
    if (lstatSync(row.root, { throwIfNoEntry: false })?.isSymbolicLink() === true) return 'unreadable';
    const real = realpathSync.native(row.root);
    if (!unaliased(row.root, real)) return 'unreadable';
  } catch {
    return 'unreadable';
  }
  return base;
}

function hasDanglingLink(path: string): boolean {
  for (let at = path; !existsSync(at) && at !== dirname(at); at = dirname(at))
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  return false;
}

function registered(context: Context, home: string): Result {
  const registry = readDoorRegistryFull(home);
  const requireRealRoot = registry.sourceFormat === REGISTRY_FORMAT;
  const rows = registry.workspaces.map((row) => ({ ...shown(row), state: doorRowState(row, requireRealRoot) }));
  if (context.json) return json({ workspaces: rows });
  const { caps } = context;
  if (rows.length === 0)
    return human([
      line(
        [
          ...words('No workspaces registered with the MCP door. Register one with:'),
          atom('ia workspaces register <directory>'),
        ],
        'info',
        caps,
      ),
    ]);
  return human([
    [sectionLabel('Registered door workspaces', caps), ...table(terminalSafe(rows), caps)],
    line(
      words(listSummary(rows, 'registered')),
      rows.every((row) => row.state === 'present') ? 'success' : 'warning',
      caps,
    ),
  ]);
}

function requireDoorWorkspaceRoot(home: string, candidate: string): string {
  if (process.platform === 'win32' && remoteVolume(candidate) !== undefined)
    throw new Refusal(
      'IA-CORE-USAGE',
      `${candidate} is on a remote share or device path, which cannot be registered with the MCP door`,
      3,
      { path: candidate },
      'Move or clone the workspace to a local drive, then run "ia workspaces register <directory>".',
    );
  const absolute = resolve(candidate);
  if (hasDanglingLink(absolute))
    throw new Refusal(
      'IA-CORE-USAGE',
      `${absolute} leads through a link to a folder that is absent`,
      3,
      { path: absolute },
      'Repair or remove the dangling link, then run "ia workspaces register <directory>".',
    );
  let real: string | undefined;
  try {
    real = realpathSync.native(absolute);
  } catch {
    real = undefined;
  }
  const hasSource = real !== undefined && statSync(join(real, '.ia/src'), { throwIfNoEntry: false })?.isDirectory();
  if (real === undefined || !hasSource) {
    const path = commandPath(absolute);
    throw new Refusal(
      'IA-DB-ROOT-INVALID',
      `${absolute} is not a workspace: it holds no .ia/src`,
      3,
      { path: absolute },
      path !== undefined
        ? `Run "ia init ${path}" to see what a new workspace there would contain.`
        : `From that directory, run "ia init ." to see what a new workspace there would contain; ${PATH_OMITTED}.`,
    );
  }
  if (within(home, real) || sameRoot(join(real, '.ia'), home))
    throw new Refusal(
      'IA-DIST-PATH-UNSAFE',
      `${real} is inside the IA home ${home}; a workspace lives elsewhere`,
      3,
      { path: real },
      'Move the workspace out of the IA home, then run "ia workspaces register <directory>" with its new location.',
    );
  return real;
}

function withDoorState(row: RegisteredWorkspace, requireRealRoot: boolean) {
  return { ...shown(row), state: doorRowState(row, requireRealRoot) };
}

function classifyExistingDoorRows(
  registry: WorkspaceRegistry,
  home: string,
  real: string,
  requestedId: string | undefined,
  label: string | undefined,
): {
  readonly requireRealRoot: boolean;
  readonly held: RegisteredWorkspace;
  readonly toRepair: readonly RegisteredWorkspace[];
  readonly stillUnreadable: readonly RegisteredWorkspace[];
} | null {
  const requireRealRoot = registry.sourceFormat === REGISTRY_FORMAT;
  const matched = registry.workspaces.filter((row) => sameWorkspace(row.root, real));
  if (matched.length === 0) return null;
  const stale = matched.filter((row) => row.root !== real);
  let held: RegisteredWorkspace;
  let toRepair: readonly RegisteredWorkspace[];
  if (requestedId !== undefined) {
    held = matched.find((row) => row.id === requestedId) ?? matched[0]!;
    toRepair = held.root !== real ? [held] : [];
  } else if (label !== undefined) {
    const byLabel = matched.filter((row) => row.label === label);
    const staleByLabel = byLabel.filter((row) => row.root !== real);
    held = staleByLabel[0] ?? byLabel[0] ?? stale[0] ?? matched[0]!;
    toRepair = byLabel.length > 0 ? staleByLabel : [];
  } else {
    held = stale[0] ?? matched[0]!;
    toRepair = stale;
  }
  if ((requestedId !== undefined && requestedId !== held.id) || (label !== undefined && label !== held.label)) {
    // Legacy IDs can contain spaces. Never emit a flag or a shell expression as a suggested argument.
    const target = /^[\p{L}\p{N}][\p{L}\p{N}._ -]*$/u.test(held.id) ? quote(held.id) : '<id>';
    throw new Refusal(
      'IA-CLI-REGISTRY-EXISTS',
      `${real} is already registered with the MCP door as ${held.id}; unregister it first to change its id or label`,
      3,
      { path: registryPath(home) },
      `Run "ia workspaces unregister ${target}" first, then register the workspace again with the id or label you want.`,
    );
  }
  const repairedIds = new Set(toRepair.map((row) => row.id));
  const stillUnreadable = matched.filter(
    (row) => !repairedIds.has(row.id) && doorRowState(row, requireRealRoot) === 'unreadable',
  );
  return { requireRealRoot, held, toRepair, stillUnreadable };
}

function unreadableSiblingWarning(
  unreadableRows: readonly RegisteredWorkspace[],
  real: string,
  caps: Capabilities,
): readonly (readonly string[])[] {
  if (unreadableRows.length === 0) return [];
  const ids = unreadableRows.map((entry) => terminalText(entry.id)).join(', ');
  const path = commandPath(real);
  const advice =
    path !== undefined
      ? `run "ia workspaces register ${path}" without --id or "ia workspaces unregister <id>" to repair it.`
      : `from that folder, run "ia workspaces register ." without --id or "ia workspaces unregister <id>" to repair it; ${PATH_OMITTED}.`;
  return [line(remedyWords(`Note: row ${ids} for this folder is still unreadable; ${advice}`), 'warning', caps)];
}

async function register(context: Context, home: string, directory: string | undefined): Promise<Result> {
  const { args, host, caps } = context;
  const candidate = directory === undefined ? discoverRoot(host.cwd, home) : resolve(host.cwd, directory);
  if (candidate === undefined)
    throw new Refusal(
      'IA-DB-ROOT-INVALID',
      `No workspace (.ia/src) holds ${host.cwd}`,
      3,
      null,
      'Run "ia workspaces register <directory>" naming the workspace to register with the MCP door.',
    );
  const real = requireDoorWorkspaceRoot(home, candidate);
  const requestedId = args.value('id');
  const label = args.value('label');
  const id = requestedId ?? defaultTrackId(real);
  const key = workspaceKey(real);

  // Validate against current registry before prompting so conflicts refuse before asking.
  const precheckRegistry = readDoorRegistryFull(home);
  const precheck = precheckRegistry.workspaces;
  const existing = classifyExistingDoorRows(precheckRegistry, home, real, requestedId, label);
  const existingByRoot = existing?.held;
  const rowsToRepair = existing?.toRepair ?? [];
  const needsRootRepair = rowsToRepair.length > 0;
  if (existing !== null && !needsRootRepair) {
    if (context.json)
      return json({
        status: 'already',
        registered: true,
        workspace: withDoorState(existing.held, existing.requireRealRoot),
        ...(existing.stillUnreadable.length > 0
          ? { unreadableRows: existing.stillUnreadable.map((r) => withDoorState(r, existing.requireRealRoot)) }
          : {}),
      });
    const row = terminalSafe(existing.held);
    const mainLine = line(
      [atom(row.root, null, 0), ...words(`is already registered with the MCP door as ${row.id}.`)],
      'info',
      caps,
    );
    return human([mainLine, ...unreadableSiblingWarning(existing.stillUnreadable, real, caps)]);
  }
  const effectiveId = existingByRoot !== undefined ? existingByRoot.id : id;
  const effectiveLabel = existingByRoot !== undefined ? (label ?? existingByRoot.label) : label;
  const existingById = existingByRoot === undefined ? precheck.find((row) => row.id === effectiveId) : undefined;
  if (existingById !== undefined)
    throw new Refusal(
      'IA-CLI-REGISTRY-ID',
      `The id ${effectiveId} is already registered with the MCP door for ${existingById.root}`,
      3,
      { path: registryPath(home) },
      'Run "ia workspaces registered" to inspect registered ids, then register the workspace under another id.',
    );

  const summaryRows = needsRootRepair ? rowsToRepair : [{ id: effectiveId, root: real }];
  const summary = document([
    [
      sectionLabel('Register with MCP door', caps),
      ...summaryRows.flatMap((entry) =>
        line(
          [
            atom(terminalText(entry.id), null, 0),
            atom(terminalText(real), null, 2),
            ...words(`(identity ${key}, writes workspace-locations.json)`),
          ],
          'info',
          caps,
        ),
      ),
    ],
  ]);
  const approved =
    args.flag('yes') ||
    (await confirm(host.interaction, summary, 'Admit this workspace to the MCP door registry? [y/N] '));
  if (!approved) {
    if (context.json)
      return json({
        status: 'cancelled',
        registered: false,
        workspace: { id: effectiveId, root: real, label: effectiveLabel ?? null },
      });
    return human([line(words('Registration cancelled. Nothing was written.'), 'info', caps)]);
  }

  const outcome = await withRegistryLock(
    home,
    () => {
      const currentRegistry = readDoorRegistryFull(home);
      const current = currentRegistry.workspaces;
      const locked = classifyExistingDoorRows(currentRegistry, home, real, requestedId, label);
      if (locked !== null) {
        if (locked.toRepair.length === 0)
          return {
            status: 'already' as const,
            row: locked.held,
            repaired: [] as RegisteredWorkspace[],
            stillUnreadable: locked.stillUnreadable,
            requireRealRoot: locked.requireRealRoot,
          };
        // Repair stored non-canonical/symlink root(s) for the same physical workspace to its real path, keeping each
        // row's existing id intact (even when it contains spaces).
        const repaired: RegisteredWorkspace[] = [];
        for (const row of locked.toRepair) {
          repaired.push(
            registerWorkspace(home, {
              id: row.id,
              root: real,
              ...(row.label === undefined ? {} : { label: row.label }),
            }),
          );
        }
        return {
          status: 'registered' as const,
          row: repaired[0]!,
          repaired,
          stillUnreadable: locked.stillUnreadable,
          requireRealRoot: true,
        };
      }
      const collision = current.find((row) => row.id === effectiveId);
      if (collision !== undefined)
        throw new Refusal(
          'IA-CLI-REGISTRY-ID',
          `The id ${effectiveId} is already registered with the MCP door for ${collision.root}`,
          3,
          { path: registryPath(home) },
          'Run "ia workspaces registered" to inspect registered ids, then register the workspace under another id.',
        );
      const row = registerWorkspace(home, {
        id: effectiveId,
        root: real,
        ...(effectiveLabel === undefined ? {} : { label: effectiveLabel }),
      });
      return {
        status: 'registered' as const,
        row,
        repaired: [] as RegisteredWorkspace[],
        stillUnreadable: [] as RegisteredWorkspace[],
        requireRealRoot: true,
      };
    },
    { signal: host.signal },
  );

  if (context.json)
    return json({
      status: outcome.status,
      registered: true,
      workspace: withDoorState(outcome.row, outcome.requireRealRoot),
      ...(outcome.repaired.length > 1
        ? { repaired: outcome.repaired.map((r) => withDoorState(r, outcome.requireRealRoot)) }
        : {}),
      ...(outcome.stillUnreadable.length > 0
        ? { unreadableRows: outcome.stillUnreadable.map((r) => withDoorState(r, outcome.requireRealRoot)) }
        : {}),
    });
  const row = terminalSafe(outcome.row);
  const repairedIds = outcome.repaired.map((entry) => terminalText(entry.id));
  const mainLine =
    outcome.status === 'registered'
      ? line(
          [
            ...words(`Registered ${repairedIds.length > 1 ? repairedIds.join(', ') : row.id} with the MCP door at`),
            atom(`${row.root}.`),
          ],
          'success',
          caps,
        )
      : line(
          [atom(row.root, null, 0), ...words(`is already registered with the MCP door as ${row.id}.`)],
          'info',
          caps,
        );
  return human([mainLine, ...unreadableSiblingWarning(outcome.stillUnreadable, real, caps)]);
}

async function unregister(context: Context, home: string, target: string): Promise<Result> {
  const { args, host, caps } = context;
  const current = readDoorRegistry(home);
  const byId = current.find((row) => row.id === target);
  const matchedRows: readonly RegisteredWorkspace[] =
    byId !== undefined
      ? [byId]
      : (() => {
          const resolved = resolve(host.cwd, target);
          const physical = current.filter((row) => sameWorkspace(row.root, resolved));
          if (physical.length > 0) return physical;
          return current.filter((row) => !existsSync(row.root) && sameRoot(row.root, resolved));
        })();
  if (matchedRows.length === 0)
    throw new Refusal(
      'IA-CORE-REGISTRY-UNKNOWN',
      `No registered workspace has the id or root ${target}`,
      3,
      null,
      'Run "ia workspaces registered" for the registered door workspace ids and roots.',
    );

  const summary = document([
    [
      sectionLabel('Unregister from MCP door', caps),
      ...matchedRows.flatMap((row) =>
        line([atom(terminalText(row.id), null, 0), atom(terminalText(row.root), null, 2)], 'info', caps),
      ),
    ],
  ]);
  const approved =
    args.flag('yes') ||
    (await confirm(host.interaction, summary, 'Remove this workspace from the MCP door registry? [y/N] '));
  if (!approved) {
    if (context.json) return json({ removed: null, unregistered: false });
    return human([line(words('Unregistration cancelled. Nothing was written.'), 'info', caps)]);
  }

  const expectedRoot = matchedRows[0]!.root;
  const unregisterKey = byId !== undefined ? byId.id : target;
  const outcome = await withRegistryLock(
    home,
    () => {
      try {
        return unregisterWorkspaceDetailed(home, unregisterKey, host.cwd, undefined, expectedRoot);
      } catch (error) {
        if (error instanceof MethodError && error.code === 'IA-CORE-REGISTRY-UNKNOWN')
          throw new Refusal(
            'IA-CORE-REGISTRY-UNKNOWN',
            `No registered workspace has the id or root ${target}`,
            3,
            null,
            'Run "ia workspaces registered" for the registered door workspace ids and roots.',
          );
        if (error instanceof MethodError && error.code === 'IA-CORE-REGISTRY-CHANGED')
          throw new Refusal(
            'IA-CLI-CONFLICT',
            error.message,
            3,
            { path: registryPath(home) },
            'Run "ia workspaces registered" to inspect the updated door registry before retrying.',
          );
        throw error;
      }
    },
    { signal: host.signal },
  );

  if (context.json) {
    return json({
      removed: shown(outcome.primary),
      ...(outcome.removed.length > 1 ? { removedAll: outcome.removed.map(shown) } : {}),
      ...(outcome.remainingForRoot.length > 0 ? { remainingForRoot: outcome.remainingForRoot.map(shown) } : {}),
      unregistered: true,
    });
  }
  const removedIds = outcome.removed.map((row) => terminalText(row.id)).join(', ');
  const shownPrimary = terminalSafe(outcome.primary);
  const blocks: (readonly string[])[] = [
    line(
      [
        ...words(`Unregistered ${removedIds}`),
        atom(`(${shownPrimary.root})`),
        ...words('from the MCP door. Nothing on disk was changed.'),
      ],
      'success',
      caps,
    ),
  ];
  if (outcome.remainingForRoot.length > 0) {
    const remainingIds = outcome.remainingForRoot.map((row) => terminalText(row.id)).join(', ');
    blocks.push(
      line(
        remedyWords(
          `Warning: the folder is still admitted to the MCP door under ${remainingIds}; run "ia workspaces unregister" for each remaining id or pass the folder path to remove all rows.`,
        ),
        'warning',
        caps,
      ),
    );
  }
  return human(blocks);
}

export async function runWorkspaces(context: Context): Promise<Result> {
  const { args, host } = context;
  const [action, target, extra] = args.positionals;
  if (!ACTIONS.includes(action as Action))
    throw new UsageError('Workspaces action must be list, add, find, remove, registered, register or unregister');
  for (const [name, owners] of Object.entries(OWNED))
    if (!owners.includes(action as Action) && (args.flag(name) || args.value(name) !== undefined))
      throw new UsageError(`--${name} applies only to ${owners.map((owner) => `ia workspaces ${owner}`).join(' or ')}`);
  if (extra !== undefined || ((action === 'list' || action === 'registered') && target !== undefined))
    throw new UsageError(`Unexpected argument ${extra ?? target}`);
  if ((action === 'find' || action === 'remove' || action === 'unregister') && target === undefined)
    throw new UsageError(`Expected ${action === 'find' ? '<folder>' : '<id|directory>'}`);
  // Arguments are judged before any state is read or a root discovered (§1.2), a malformed file included.
  if ((action === 'add' || action === 'register') && args.value('id') !== undefined) checkTrackId(args.value('id')!);
  if ((action === 'register' || action === 'unregister') && !args.flag('yes')) {
    if (!host.interaction.interactive)
      throw new UsageError(`ia workspaces ${action} without a terminal requires --yes`);
    if (context.json)
      throw new UsageError(`ia workspaces ${action} --json requires --yes; a --json run is never asked to confirm`);
  }
  const home = iaHomeOf(host.env);
  if (home === undefined)
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      'IA_HOME or IA_HOST_HOME is not an absolute path, so there is no IA home to keep workspace lists in',
      3,
      null,
      'Set IA_HOME to an absolute directory, or unset it to use ~/.ia; then run "ia workspaces list".',
    );
  try {
    if (action === 'list') return list(context, home);
    if (action === 'add') return await add(context, home, target);
    if (action === 'find') return await find(context, home, target!);
    if (action === 'remove') return await remove(context, home, target!);
    if (action === 'registered') return registered(context, home);
    if (action === 'register') return await register(context, home, target);
    return await unregister(context, home, target!);
  } catch (error) {
    // writeHomeFile refuses a home that holds src/ (host plugin distribution spec §3); name the move that repairs it.
    if (!(error instanceof Refusal) && (error as { code?: unknown }).code === 'IA-DIST-PATH-UNSAFE')
      throw new Refusal(
        'IA-DIST-PATH-UNSAFE',
        (error as Error).message,
        3,
        null,
        homeSrcRemedy(home, 'ia workspaces list'),
      );
    throw error;
  }
}
