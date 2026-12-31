/**
 * The all-workspaces view (consumer CLI contract §1.2), drawn into a cell grid: a summary panel (the cached latest
 * release, the running version, and how many tracked workspaces are healthy, need attention or are missing); a
 * focus-aware divider; on the left the table of tracked workspaces, each with its class and its `cli · records · lock ·
 * kits` columns (and `plugin` from 120 columns), then the batchable offers on the selection and Find; on the right what
 * the row or entry under the cursor holds, or the batch preview (scrollable with scrollbar when overflowing); a divider;
 * and the key bar (or cursor-aware text prompt). From 80 to 99 columns the pane sits below the list. A row shows `?`
 * until its result arrives (or its display-only cached summary while refreshing). Pure.
 */
import { displayFix } from '../fix.js';
import type { Capabilities, SymbolName } from '../render.js';
import { statusSymbol } from '../render.js';
import type { BatchChoice, RepoPlan } from './batch-plan.js';
import { BATCH_BASE, installLine } from './batch-plan.js';
import { clampScroll } from './focus.js';
import type { Grid } from './grid.js';
import type { FocusPane, PaneMetrics, Prompt } from './layout-repo.js';
import {
  AREA_SYMBOL,
  canvas,
  drawFocusDivider,
  MIN_COLUMNS,
  MIN_ROWS,
  pasteSuppressedText,
  SIDE_BY_SIDE,
  styleForSymbol,
  wrap,
} from './layout-repo.js';
import type { Step } from './offers.js';
import type { CellStyle } from './theme.js';
import { spinnerFrame, THEME } from './theme.js';
import type { KeyHint } from './widgets.js';
import { drawKeyBar, drawTextPrompt } from './widgets.js';
import type { RepoClass, RepoRow, Summary } from './workspaces-state.js';
import { classify } from './workspaces-state.js';
import { graphemes, pad, stringWidth, truncate, truncateMiddle } from './width.js';

/** The plugin column appears from this many columns. */
export const PLUGIN_COLUMNS = 120;
export interface BatchPreview {
  readonly choice: BatchChoice;
  readonly repos: readonly RepoPlan[];
  readonly deferred: readonly Step[];
}
export interface FoundList {
  readonly folder: string;
  readonly roots: readonly string[];
  /** Roots already tracked; shown, never selectable. */
  readonly tracked: ReadonlySet<number>;
  readonly selected: ReadonlySet<number>;
  readonly cursor: number;
}
export interface AllLayoutInput {
  readonly repos: readonly RepoRow[];
  readonly summary: Summary;
  readonly selected: ReadonlySet<number>;
  /** One cursor over the table rows, then the batch choices, then Find. */
  readonly cursor: number;
  readonly choices: readonly BatchChoice[];
  readonly preview: BatchPreview | null;
  readonly found: FoundList | null;
  readonly message: string | null;
  readonly prompt: Prompt | null;
  /** Tab leads to this workspace's own view. */
  readonly repoTab: boolean;
  readonly caps: Capabilities;
  readonly columns: number;
  readonly rows: number;
  /** Vertical scroll offset for the right/bottom detail pane. */
  readonly paneScroll?: number;
  /** Active keyboard focus pane; defaults to `'list'`. */
  readonly focusedPane?: FocusPane;
  /** True while background/initial loading is active. */
  readonly loading?: boolean;
  /** Animation frame counter for the refreshing spinner. */
  readonly spinnerTick?: number;
  /** True while Decision 1 bracketed paste suppression is active. */
  readonly pasteSuppressed?: boolean;
}
export const FIND_TITLE = 'Find workspaces in a folder…';

/** Where the cursor is: a table row, a batch choice, or Find. */
export type Item =
  | { readonly kind: 'repo'; readonly index: number }
  | { readonly kind: 'choice'; readonly index: number }
  | { readonly kind: 'find' };
export function itemAt(cursor: number, repos: number, choices: number): Item {
  if (cursor < repos) return { kind: 'repo', index: cursor };
  if (cursor < repos + choices) return { kind: 'choice', index: cursor - repos };
  return { kind: 'find' };
}
export const itemCount = (repos: number, choices: number): number => repos + choices + 1;

export interface AllGeometry {
  readonly panel: number;
  readonly top: number;
  readonly body: number;
  readonly split: number | null;
  readonly list: { readonly top: number; readonly height: number; readonly width: number };
  readonly pane: { readonly top: number; readonly left: number; readonly height: number; readonly width: number };
}

/** Where each part of the all-workspaces view goes for a terminal size; null when too small. */
export function allGeometry(summary: Summary, ascii: boolean, columns: number, rows: number): AllGeometry | null {
  if (columns < MIN_COLUMNS || rows < MIN_ROWS) return null;
  const panel = summaryLines(summary, ascii, columns - 2).length;
  const top = panel + 1;
  const body = rows - panel - 3;
  const side = columns >= SIDE_BY_SIDE;
  const split = side ? Math.floor(columns * 0.58) : null;
  const listHeight = side ? body : Math.floor((body - 1) / 2);
  const listWidth = split ?? columns;
  const pane = side
    ? { top, left: split! + 2, height: body, width: columns - split! - 3 }
    : { top: top + listHeight + 1, left: 1, height: body - listHeight - 1, width: columns - 2 };
  return {
    panel,
    top,
    body,
    split,
    list: { top, height: listHeight, width: listWidth },
    pane,
  };
}

const CLASS_SYMBOL: Readonly<Record<RepoClass, SymbolName>> = {
  healthy: 'success',
  failing: 'warning',
  warning: 'warning',
  unchecked: 'unknown',
  loading: 'unknown',
  failed: 'unknown',
  missing: 'unreported',
  unreadable: 'unknown',
};
/** One column wide in both symbol sets, so a table column lines up. */
const COMPACT: Readonly<Record<SymbolName, string>> = {
  success: '+',
  error: 'x',
  warning: '!',
  unknown: '?',
  info: '*',
  step: '>',
  added: '+',
  removed: '-',
  updated: '~',
  setup: 'o',
  unreported: '-',
};
const symbol = (name: SymbolName, ascii: boolean): { text: string; style: CellStyle } => {
  const found = statusSymbol(name, ascii);
  return { text: ascii ? COMPACT[name] : found.text, style: styleForSymbol(name) };
};

interface Cell {
  readonly symbol: SymbolName | null;
  readonly text: string;
}
const UNKNOWN: Cell = { symbol: 'unknown', text: '?' };
/** The table's cells for one row: each an area's symbol and a short value. */
export function cells(row: RepoRow): { cli: Cell; records: Cell; lock: Cell; kits: Cell; plugin: Cell } {
  const state = row.console;
  if (row.state === 'loading' && row.cached === true && row.cachedSummary !== null && row.cachedSummary !== undefined) {
    const entry = row.cachedSummary;
    const area = (id: string) => entry.areas.find((item) => item.id === id);
    const status = (id: string): SymbolName => AREA_SYMBOL[area(id)?.status ?? 'absent'];
    const lockStatus = area('lock')?.status ?? 'absent';
    return {
      cli: { symbol: status('cli'), text: entry.repoVersion ?? '—' },
      records: { symbol: status('records'), text: area('records')?.summary ?? '?' },
      lock: {
        symbol: status('lock'),
        text: lockStatus === 'fail' || lockStatus === 'warn' ? 'drift' : lockStatus === 'ok' ? 'ok' : '—',
      },
      kits: { symbol: status('kits'), text: area('kits') === undefined ? '?' : '~' },
      plugin: { symbol: status('plugin'), text: area('plugin')?.summary ?? '—' },
    };
  }
  if (row.state === 'loading' || row.state === 'failed' || state === null)
    return { cli: UNKNOWN, records: UNKNOWN, lock: UNKNOWN, kits: UNKNOWN, plugin: UNKNOWN };
  const area = (id: string) => state.areas.find((entry) => entry.id === id);
  const status = (id: string): SymbolName => AREA_SYMBOL[area(id)?.status ?? 'absent'];
  const check = (id: string) => state.checks.find((entry) => entry.id === id && entry.reported);
  const errors = /(\d+) errors?/.exec(check('records')?.detail ?? '');
  const lockStatus = area('lock')?.status ?? 'absent';
  const kits = check('kits');
  const updates = state.checks.filter(
    (entry) =>
      entry.reported && entry.id.startsWith('kit-update:') && (entry.status === 'warn' || entry.status === 'fail'),
  ).length;
  return {
    cli: { symbol: status('cli'), text: state.repo?.version ?? '—' },
    records: {
      symbol: status('records'),
      text: errors === null ? (check('records') === undefined ? '—' : '0') : errors[1]!,
    },
    lock: {
      symbol: status('lock'),
      text: lockStatus === 'fail' || lockStatus === 'warn' ? 'drift' : lockStatus === 'ok' ? 'ok' : '—',
    },
    kits: {
      symbol: status('kits'),
      text: kits === undefined || kits.status === 'unknown' ? '?' : String(updates),
    },
    plugin: { symbol: status('plugin'), text: area('plugin')?.summary ?? '—' },
  };
}

interface Column {
  readonly title: string;
  readonly width: number;
  readonly pick: (row: ReturnType<typeof cells>) => Cell;
}
const COLUMNS: readonly Column[] = [
  { title: 'cli', width: 8, pick: (row) => row.cli },
  { title: 'records', width: 8, pick: (row) => row.records },
  { title: 'lock', width: 7, pick: (row) => row.lock },
  { title: 'kits', width: 5, pick: (row) => row.kits },
];
const PLUGIN: Column = { title: 'plugin', width: 18, pick: (row) => row.plugin };

/** The summary panel's text: Tracked, Healthy, Attention and Missing always; Unreadable, Unchecked and Loading when not 0. */
export function summaryText(summary: Summary, ascii: boolean): string {
  return summaryParts(summary, ascii).join('  ');
}
function summaryParts(summary: Summary, ascii: boolean): readonly string[] {
  const behind = summary.behind ? ` ${ascii ? '!' : '▲'}` : '';
  return [
    `Latest ${summary.latest ?? '?'}`,
    `Global ${summary.global}${behind}`,
    `Tracked ${summary.tracked}`,
    `Healthy ${summary.healthy}`,
    `Attention ${summary.attention}`,
    `Missing ${summary.missing}`,
    ...(summary.failed + summary.unreadable > 0 ? [`Unreadable ${summary.failed + summary.unreadable}`] : []),
    ...(summary.unchecked > 0 ? [`Unchecked ${summary.unchecked}`] : []),
    ...(summary.loading > 0 ? [`Loading ${summary.loading}`] : []),
  ];
}
/** The summary panel's lines: its parts, two spaces apart, wrapped between parts so no count is ever cut off. */
export function summaryLines(summary: Summary, ascii: boolean, width: number): readonly string[] {
  const lines: string[] = [];
  for (const part of summaryParts(summary, ascii)) {
    const last = lines.at(-1);
    if (last !== undefined && stringWidth(`${last}  ${part}`) <= width) lines[lines.length - 1] = `${last}  ${part}`;
    else lines.push(part);
  }
  return lines;
}

const label = (row: RepoRow): string => row.tracked.label ?? row.tracked.id;
interface PaneLine {
  readonly text: string;
  readonly style: CellStyle | null;
}

function repoPane(row: RepoRow, width: number, ascii: boolean, spinnerTick?: number): PaneLine[] {
  const out: PaneLine[] = [
    { text: label(row), style: THEME.heading },
    { text: truncateMiddle(row.tracked.root, width, ascii), style: THEME.muted },
  ];
  if (row.state === 'loading') {
    if (row.cached === true && row.cachedSummary !== null && row.cachedSummary !== undefined) {
      const spin = spinnerFrame(spinnerTick ?? 0, ascii);
      out.push({ text: `${spin} refreshing… (cached display summary)`, style: THEME.accent });
      if (row.cachedSummary.repoVersion !== null) {
        out.push({ text: `cached @inventarch/cli ${row.cachedSummary.repoVersion}`, style: THEME.muted });
      }
      for (const area of row.cachedSummary.areas) {
        const icon = symbol(AREA_SYMBOL[area.status], ascii).text;
        out.push({ text: `${icon} ${area.title}: ${area.summary}`, style: THEME.muted });
      }
      out.push({ text: 'Live checks running; actions unlock when fresh.', style: THEME.muted });
      return out;
    }
    return [...out, { text: 'Reading this workspace…', style: THEME.muted }];
  }
  if (row.state === 'missing')
    return [...out, { text: 'Missing: the folder is gone or no longer holds .ia/src.', style: THEME.status.warn }];
  if (row.state === 'unreadable')
    return [
      ...out,
      { text: 'Unreadable: the folder cannot be examined; check its permissions.', style: THEME.status.warn },
    ];
  if (row.failure !== null) out.push({ text: `Its ia could not report: ${row.failure}`, style: THEME.status.warn });
  const state = row.console;
  if (state === null) return out;
  out.push({
    text: state.repo === null ? 'no local copy: read by this ia' : `pins @inventarch/cli ${state.repo.version}`,
    style: null,
  });
  const troubled = state.checks.filter(
    (check) => check.reported && check.from !== 'running' && check.status !== 'ok' && check.status !== 'info',
  );
  for (const check of troubled) {
    const name: SymbolName = check.status === 'fail' ? 'error' : check.status === 'warn' ? 'warning' : 'unknown';
    out.push({ text: `${symbol(name, ascii).text} ${check.title}: ${check.detail}`, style: null });
  }
  const batchable = row.offers.filter((offer) => offer.batchable && offer.group !== 'more');
  if (batchable.length > 0) {
    out.push({ text: '', style: null }, { text: 'CAN BATCH', style: THEME.heading });
    for (const offer of batchable) out.push({ text: offer.title, style: null });
  }
  return out;
}

function choicePane(choice: BatchChoice, selected: number, width: number, ascii: boolean): PaneLine[] {
  return [
    { text: `BATCH ${choice.title}`, style: THEME.heading },
    ...wrap(
      `On ${choice.repos} of the ${selected} selected workspaces, each in a new worktree on a new branch. Enter shows the worktrees, branches and commands first.`,
      width,
      ascii,
    ).map((text) => ({ text, style: null })),
  ];
}

function previewPane(preview: BatchPreview, repos: readonly RepoRow[], width: number, ascii: boolean): PaneLine[] {
  const out: PaneLine[] = [{ text: `BATCH ${preview.choice.title} WOULD`, style: THEME.heading }];
  for (const plan of preview.repos) {
    const row = repos.find((entry) => entry.tracked.root === plan.root);
    out.push({ text: row === undefined ? plan.root : label(row), style: THEME.heading });
    if (plan.refused !== null) {
      out.push({ text: `  refused: ${plan.refused}`, style: THEME.status.warn });
      continue;
    }
    out.push(
      { text: `  worktree ${truncateMiddle(plan.worktree, Math.max(1, width - 11), ascii)}`, style: null },
      { text: `  branch   ${plan.branch}`, style: null },
    );
    // What the confirmation preview says too: a commit afterwards holds what the base and the install bring.
    for (const [name, value] of [
      ['base', BATCH_BASE],
      ['install', installLine(plan.steps)],
    ] as const)
      wrap(value, Math.max(1, width - 11), ascii).forEach((text, line) =>
        out.push({ text: `  ${(line === 0 ? name : '').padEnd(8)} ${text}`, style: null }),
      );
    // Each command in full, wrapped under its number: the preview is what the confirmation agrees to.
    plan.steps.forEach((step, index) =>
      wrap(`${index + 1}. ${displayFix(step)}`, Math.max(1, width - 11), ascii).forEach((text, line) =>
        out.push({
          text: `  ${index === 0 && line === 0 ? 'run' : '   '}      ${line === 0 ? '' : '   '}${text}`,
          style: THEME.accent,
        }),
      ),
    );
  }
  if (preview.deferred.length > 0) {
    out.push({ text: 'LEFT FOR AFTER, ONCE', style: THEME.heading });
    for (const step of preview.deferred) out.push({ text: `  ${displayFix(step)}`, style: THEME.accent });
  }
  out.push({ text: 'nothing is pushed; enter runs it', style: THEME.muted });
  return out;
}

const FIND_PANE: readonly PaneLine[] = [
  { text: 'FIND WORKSPACES', style: THEME.heading },
  { text: 'Walks a folder for workspaces and tracks', style: null },
  { text: 'the ones you choose.', style: null },
];

function buildAllPaneLines(
  input: Pick<AllLayoutInput, 'repos' | 'selected' | 'cursor' | 'choices' | 'preview' | 'found' | 'spinnerTick'> & {
    readonly width: number;
    readonly ascii: boolean;
  },
): PaneLine[] {
  if (input.found !== null) {
    return [
      { text: 'TRACK', style: THEME.heading },
      { text: `${input.found.selected.size} selected`, style: null },
    ];
  }
  if (input.preview !== null) {
    return previewPane(input.preview, input.repos, input.width, input.ascii);
  }
  const item = itemAt(input.cursor, input.repos.length, input.choices.length);
  return item.kind === 'repo'
    ? repoPane(input.repos[item.index]!, input.width, input.ascii, input.spinnerTick)
    : item.kind === 'choice'
      ? choicePane(input.choices[item.index]!, input.selected.size, input.width, input.ascii)
      : [...FIND_PANE];
}

/** Pure pane content & viewport heights matching `layoutAll` exactly, for clamped scrolling in `app.ts`. */
export function allPaneMetrics(
  input: Pick<
    AllLayoutInput,
    | 'repos'
    | 'summary'
    | 'selected'
    | 'cursor'
    | 'choices'
    | 'preview'
    | 'found'
    | 'caps'
    | 'columns'
    | 'rows'
    | 'spinnerTick'
  >,
): PaneMetrics {
  const at = allGeometry(input.summary, input.caps.ascii, input.columns, input.rows);
  if (at === null) return { contentHeight: 0, viewportHeight: 0 };
  const lines = buildAllPaneLines({ ...input, width: at.pane.width, ascii: input.caps.ascii });
  return { contentHeight: lines.length, viewportHeight: at.pane.height };
}

function keyHints(input: AllLayoutInput, focusedPane: FocusPane, ascii: boolean): readonly KeyHint[] {
  if (input.found !== null) {
    return [
      { key: 'space', label: 'select' },
      { key: 'enter', label: 'track' },
      { key: 'esc', label: 'cancel' },
    ];
  }
  if (input.preview !== null) {
    return [
      { key: 'enter', label: 'run' },
      { key: 'esc', label: 'cancel' },
      { key: 'q', label: 'quit' },
    ];
  }
  if (focusedPane === 'pane') {
    return [
      { key: ascii ? 'j/k' : '↑↓', label: 'scroll' },
      { key: ascii ? '<-' : '←', label: 'list' },
      ...(input.repoTab ? [{ key: 'tab', label: 'this repo' }] : []),
      { key: 'r', label: 'refresh' },
      { key: 'q', label: 'quit' },
    ];
  }
  return [
    { key: 'space', label: 'select' },
    { key: 'a', label: 'select needing' },
    { key: 'enter', label: 'open' },
    { key: 'b', label: 'batch' },
    { key: 'f', label: 'find' },
    ...(input.repoTab ? [{ key: 'tab', label: 'this repo' }] : []),
    { key: 'r', label: 'refresh' },
    { key: 'q', label: 'quit' },
  ];
}

interface ListLine {
  readonly item: number | null;
  readonly draw: (grid: Grid, x: number, y: number, width: number) => void;
}

export function layoutAll(input: AllLayoutInput): Grid {
  const { caps, columns, rows } = input;
  const ascii = caps.ascii;
  const focusedPane: FocusPane = input.found !== null ? 'list' : (input.focusedPane ?? 'list');
  const listFocused = focusedPane === 'list';
  const paneFocused = focusedPane === 'pane';
  const loading = input.loading === true;
  const spinnerTick = input.spinnerTick ?? 0;
  const grid = canvas(columns, rows, ascii);
  const at = allGeometry(input.summary, ascii, columns, rows);
  if (at === null) {
    grid.putStyled(
      0,
      0,
      `Terminal too small (need ${MIN_COLUMNS}${ascii ? 'x' : '×'}${MIN_ROWS})`,
      THEME.status.warn,
      undefined,
      ascii,
    );
    return grid;
  }

  const summary = summaryLines(input.summary, ascii, columns - 2);
  summary.forEach((line, y) => grid.putStyled(1, y, line, THEME.heading, columns - 2, ascii));
  const { panel, top, body, split, list, pane } = at;
  const listTitle = input.found !== null ? 'FOUND' : 'WORKSPACES';
  const paneTitle = input.preview !== null ? 'PREVIEW' : 'DETAILS';
  const horizontal = ascii ? '-' : '─';

  // Top focus-aware divider(s) & split vertical.
  if (split !== null) {
    drawFocusDivider(grid, 0, panel, split, listTitle, listFocused, ascii);
    grid.putStyled(split, panel, ascii ? '+' : '┬', THEME.border, 1, ascii);
    drawFocusDivider(grid, split + 1, panel, columns - split - 1, paneTitle, paneFocused, ascii);
    for (let y = top; y < top + body; y += 1) {
      grid.putStyled(split, y, ascii ? '|' : '│', THEME.border, 1, ascii);
    }
  } else {
    drawFocusDivider(grid, 0, panel, columns, listTitle, listFocused, ascii);
    drawFocusDivider(grid, 0, pane.top - 1, columns, paneTitle, paneFocused, ascii);
  }

  // Bottom divider.
  grid.putStyled(0, rows - 2, horizontal.repeat(columns), THEME.border, undefined, ascii);
  if (split !== null) grid.putStyled(split, rows - 2, ascii ? '+' : '┴', THEME.border, 1, ascii);

  // The table header stays put; the lines below it scroll together.
  const extra = columns >= PLUGIN_COLUMNS ? [...COLUMNS, PLUGIN] : COLUMNS;
  const fixed = extra.reduce((sum, column) => sum + column.width + 1, 0);
  const nameWidth = Math.max(8, list.width - 9 - fixed);
  const lines: ListLine[] = [];
  const mark = (g: Grid, x: number, y: number, chosen: boolean): void => {
    const pointerStyle = chosen ? (listFocused ? THEME.selection : THEME.selectionInactive) : null;
    g.putStyled(x, y, chosen ? (ascii ? '>' : '›') : ' ', pointerStyle, 1, ascii);
  };
  const choices = input.choices;
  if (input.found !== null) {
    const found = input.found;
    lines.push({
      item: null,
      draw: (g, x, y, w) =>
        g.putStyled(x, y, `FOUND IN ${truncateMiddle(found.folder, w - 10, ascii)}`, THEME.heading, w, ascii),
    });
    if (found.roots.length === 0)
      lines.push({
        item: null,
        draw: (g, x, y, w) => g.putStyled(x + 2, y, 'No workspaces here.', THEME.muted, w - 2, ascii),
      });
    found.roots.forEach((root, index) =>
      lines.push({
        item: index,
        draw: (g, x, y, w) => {
          const chosen = index === found.cursor;
          if (chosen && listFocused) g.fillRect(0, y, list.width, 1, THEME.selection, ' ', ascii);
          mark(g, x, y, chosen);
          const box = found.tracked.has(index) ? '[=]' : found.selected.has(index) ? '[x]' : '[ ]';
          const rowStyle = chosen ? (listFocused ? THEME.selection : THEME.selectionInactive) : null;
          g.putStyled(x + 2, y, box, rowStyle, undefined, ascii);
          const note = found.tracked.has(index) ? '  (tracked)' : '';
          g.putStyled(x + 6, y, truncateMiddle(root, w - 6 - note.length, ascii) + note, rowStyle, w - 6, ascii);
        },
      }),
    );
  } else {
    if (input.repos.length === 0)
      lines.push({
        item: null,
        draw: (g, x, y, w) => g.putStyled(x + 2, y, 'No workspaces are tracked yet.', THEME.muted, w - 2, ascii),
      });
    input.repos.forEach((row, index) =>
      lines.push({
        item: index,
        draw: (g, x, y) => {
          const chosen = input.cursor === index;
          const rowBg = chosen && listFocused ? THEME.selection.bg : undefined;
          const withBg = (style: CellStyle | null): CellStyle | null =>
            rowBg === undefined ? style : style === null ? { bg: rowBg } : { ...style, bg: rowBg };
          if (chosen && listFocused) g.fillRect(0, y, list.width, 1, THEME.selection, ' ', ascii);
          mark(g, x, y, chosen);
          g.putStyled(x + 2, y, input.selected.has(index) ? '[x]' : '[ ]', withBg(null), undefined, ascii);
          const kind = symbol(CLASS_SYMBOL[classify(row)], ascii);
          g.putStyled(x + 6, y, kind.text, withBg(kind.style), undefined, ascii);
          const nameStyle = chosen ? (listFocused ? THEME.selection : THEME.selectionInactive) : null;
          g.putStyled(x + 8, y, pad(label(row), nameWidth, ascii), nameStyle, nameWidth, ascii);
          let colAt = x + 8 + nameWidth + 1;
          const values = cells(row);
          for (const column of extra) {
            const cell = column.pick(values);
            if (row.state === 'missing' || row.state === 'unreadable') break;
            const shown = cell.symbol === null ? null : symbol(cell.symbol, ascii);
            if (shown !== null) g.putStyled(colAt, y, shown.text, withBg(shown.style), undefined, ascii);
            if (cell.symbol !== 'unreported' || cell.text !== '—')
              g.putStyled(colAt + 2, y, cell.text, withBg(null), column.width - 2, ascii);
            colAt += column.width + 1;
          }
          if (row.state === 'missing' || row.state === 'unreadable') {
            g.putStyled(colAt, y, row.state, withBg(THEME.muted), undefined, ascii);
          }
        },
      }),
    );
    lines.push({ item: null, draw: () => {} });
    const selectedCount = input.selected.size;
    lines.push({
      item: null,
      draw: (g, x, y, w) =>
        g.putStyled(
          x,
          y,
          selectedCount === 0 ? 'BATCH: SELECT WORKSPACES' : `BATCH ON ${selectedCount} SELECTED`,
          listFocused ? THEME.heading : THEME.muted,
          w,
          ascii,
        ),
    });
    if (selectedCount > 0 && choices.length === 0)
      lines.push({
        item: null,
        draw: (g, x, y, w) => g.putStyled(x + 2, y, 'Nothing to batch on the selection.', THEME.muted, w - 2, ascii),
      });
    choices.forEach((choice, index) => {
      const item = input.repos.length + index;
      lines.push({
        item,
        draw: (g, x, y, w) => {
          const chosen = input.cursor === item;
          const rowBg = chosen && listFocused ? THEME.selection.bg : undefined;
          if (chosen && listFocused) g.fillRect(0, y, list.width, 1, THEME.selection, ' ', ascii);
          mark(g, x + 1, y, chosen);
          const count = `${choice.repos} ${choice.repos === 1 ? 'repo' : 'repos'}`;
          g.putStyled(
            x + 3,
            y,
            truncate(choice.title, w - 6 - count.length, ascii),
            chosen ? (listFocused ? THEME.selection : THEME.selectionInactive) : null,
            undefined,
            ascii,
          );
          g.putStyled(
            x + w - 1 - count.length,
            y,
            count,
            rowBg !== undefined ? { ...THEME.muted, bg: rowBg } : THEME.muted,
            undefined,
            ascii,
          );
        },
      });
    });
    lines.push({
      item: null,
      draw: (g, x, y, w) => g.putStyled(x, y, 'MORE', listFocused ? THEME.heading : THEME.muted, w, ascii),
    });
    const find = input.repos.length + choices.length;
    lines.push({
      item: find,
      draw: (g, x, y, w) => {
        const chosen = input.cursor === find;
        if (chosen && listFocused) g.fillRect(0, y, list.width, 1, THEME.selection, ' ', ascii);
        mark(g, x + 1, y, chosen);
        g.putStyled(
          x + 3,
          y,
          FIND_TITLE,
          chosen ? (listFocused ? THEME.selection : THEME.selectionInactive) : null,
          w - 4,
          ascii,
        );
      },
    });
  }

  // The header row, then the list in its viewport, scrolled just enough to show the cursor.
  if (input.found === null) {
    let colAt = 9 + nameWidth + 1;
    grid.putStyled(9, top, 'workspace', THEME.muted, nameWidth, ascii);
    for (const column of extra) {
      grid.putStyled(colAt, top, column.title, THEME.muted, column.width, ascii);
      colAt += column.width + 1;
    }
  }
  const viewport = input.found === null ? list.height - 1 : list.height;
  const startY = input.found === null ? top + 1 : top;
  const cursor = input.found === null ? input.cursor : input.found.cursor;
  const cursorLine = lines.findIndex((line) => line.item === cursor);
  const first = cursorLine < viewport ? 0 : Math.min(cursorLine - viewport + 1, Math.max(0, lines.length - viewport));
  lines.slice(first, first + viewport).forEach((line, index) => line.draw(grid, 1, startY + index, list.width - 2));

  // The pane, clamped and scrollable with scrollbar when overflowing.
  const paneLines = buildAllPaneLines({
    repos: input.repos,
    selected: input.selected,
    cursor: input.cursor,
    choices,
    preview: input.preview,
    found: input.found,
    ...(input.spinnerTick === undefined ? {} : { spinnerTick: input.spinnerTick }),
    width: pane.width,
    ascii,
  });
  const paneStart = clampScroll(input.paneScroll ?? 0, paneLines.length, pane.height);
  paneLines.slice(paneStart, paneStart + pane.height).forEach((line, index) => {
    grid.putStyled(pane.left, pane.top + index, line.text, line.style, pane.width, ascii);
  });
  grid.drawScrollbar(columns - 1, pane.top, pane.height, paneStart, paneLines.length, pane.height, {
    focused: paneFocused,
    ascii,
  });

  // Message or refreshing badge on lower divider.
  if (input.message !== null) {
    grid.putStyled(2, rows - 2, ` ${input.message} `, THEME.status.warn, columns - 4, ascii);
  } else if (loading) {
    const spin = spinnerFrame(spinnerTick, ascii);
    grid.putStyled(2, rows - 2, ` ${spin} refreshing… `, THEME.badge.refreshing, columns - 4, ascii);
  }

  // Footer: cursor-aware prompt or key hint bar (with Decision 1 paste-suppressed status hint).
  const pasteSuppressed = input.pasteSuppressed === true;
  if (input.prompt === null) {
    drawKeyBar(grid, rows - 1, {
      hints: keyHints(input, focusedPane, ascii),
      ...(pasteSuppressed ? { notice: pasteSuppressedText(ascii) } : {}),
      ascii,
    });
  } else {
    const { label: name, value, error } = input.prompt;
    const promptCursor = input.prompt.cursor ?? graphemes(value).length;
    drawTextPrompt(grid, rows - 1, {
      label: name,
      value,
      cursor: promptCursor,
      error,
      pasteSuppressed,
      pasteSuppressedText: pasteSuppressedText(ascii),
      ascii,
      color: caps.color,
    });
  }
  return grid;
}
