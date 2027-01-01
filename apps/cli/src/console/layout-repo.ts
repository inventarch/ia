/**
 * The single-repo view (consumer CLI contract §1.2), drawn into a cell grid: a status panel of areas in rows of three; a
 * focus-aware divider; the offer list on the left, grouped, with its own scroll viewport; the right pane with what the
 * selected offer does, the commands it runs and what it changes (or the diagnostics table, or the keys), plus a
 * proportional scrollbar when overflowing; a divider; and the key bar (or cursor-aware text prompt). From 80 to 99
 * columns the pane sits below the list; at 100 or more beside it; below 80×20 a one-line notice replaces everything.
 * The panel and the key bar never move: only the list and the pane scroll. Pure.
 */
import { displayFix } from '../fix.js';
import type { Capabilities, Role, SymbolName } from '../render.js';
import { statusSymbol } from '../render.js';
import { clampScroll } from './focus.js';
import { Grid } from './grid.js';
import type { Group, Offer } from './offers.js';
import type { AreaStatus, ConsoleCheck, ConsoleState } from './state.js';
import type { CellStyle } from './theme.js';
import { focusChromeFor, spinnerFrame, THEME } from './theme.js';
import type { KeyHint } from './widgets.js';
import { drawKeyBar, drawTextPrompt } from './widgets.js';
import { graphemes, stringWidth, truncate } from './width.js';

export type View = 'offers' | 'diagnostics' | 'help';
export type FocusPane = 'list' | 'pane';

export interface Prompt {
  readonly label: string;
  readonly value: string;
  /** Grapheme cursor index in `[0, graphemes(value).length]`; defaults to end of `value` when omitted. */
  readonly cursor?: number;
  readonly error: string | null;
}

export interface LayoutInput {
  readonly state: ConsoleState;
  readonly offers: readonly Offer[];
  readonly selected: number;
  readonly scroll: { readonly list: number; readonly pane: number };
  readonly view: View;
  readonly message: string | null;
  readonly prompt: Prompt | null;
  readonly caps: Capabilities;
  readonly columns: number;
  readonly rows: number;
  /** Opened from the all-workspaces table, to which Escape returns. */
  readonly drilled?: boolean;
  /** Active keyboard focus pane; defaults to `'list'` in offers view and `'pane'` in diagnostics/help. */
  readonly focusedPane?: FocusPane;
  /** True while initial or live off-thread diagnostics are still loading/refreshing. */
  readonly loading?: boolean;
  /** Animation frame counter for the refreshing spinner. */
  readonly spinnerTick?: number;
  /** True while Decision 1 bracketed paste suppression is active. */
  readonly pasteSuppressed?: boolean;
}

/** Scrollable pane content and viewport metrics used by `app.ts` to clamp scroll offsets identically to layout. */
export interface PaneMetrics {
  readonly contentHeight: number;
  readonly viewportHeight: number;
}

export const MIN_COLUMNS = 80;
export const MIN_ROWS = 20;
export const SIDE_BY_SIDE = 100;

export const PASTE_SUPPRESSED_UNICODE = 'Paste suppressed — waiting for end or Ctrl-C';
export const PASTE_SUPPRESSED_ASCII = 'Paste suppressed - waiting for end or Ctrl-C';
export const pasteSuppressedText = (ascii: boolean): string =>
  ascii ? PASTE_SUPPRESSED_ASCII : PASTE_SUPPRESSED_UNICODE;

export const AREA_SYMBOL: Readonly<Record<AreaStatus, SymbolName>> = {
  fail: 'error',
  warn: 'warning',
  unknown: 'unknown',
  setup: 'setup',
  ok: 'success',
  absent: 'unreported',
};
const CHECK_SYMBOL: Readonly<Record<ConsoleCheck['status'], SymbolName>> = {
  fail: 'error',
  warn: 'warning',
  unknown: 'unknown',
  info: 'info',
  ok: 'success',
};
const SYMBOL_STYLE: Readonly<Record<SymbolName, CellStyle>> = {
  success: THEME.status.ok,
  error: THEME.status.fail,
  warning: THEME.status.warn,
  unknown: THEME.status.unknown,
  info: THEME.status.info,
  step: THEME.accent,
  added: THEME.status.ok,
  removed: THEME.status.fail,
  updated: THEME.status.warn,
  setup: THEME.status.setup,
  unreported: THEME.status.unreported,
};
const ROLE_STYLE: Readonly<Record<Role, CellStyle>> = {
  bold: THEME.heading,
  dim: THEME.muted,
  red: THEME.status.fail,
  yellow: THEME.status.warn,
  green: THEME.status.ok,
  cyan: THEME.accent,
};
const HEADERS: Readonly<Record<Group, string>> = { attention: 'NEEDS ATTENTION', setup: 'SET UP', more: 'MORE' };
const FROM: Readonly<Record<ConsoleCheck['from'], string>> = {
  running: 'running',
  repo: 'repo',
  'in-process': 'local',
};

/** Maps a semantic `SymbolName` to its InventArch Instrument `CellStyle`. */
export function styleForSymbol(name: SymbolName): CellStyle {
  return SYMBOL_STYLE[name];
}

/** Where each part of the view goes for a terminal size; null when the terminal is too small. */
export interface Geometry {
  readonly panel: number;
  readonly list: { readonly top: number; readonly height: number; readonly width: number };
  readonly pane: { readonly top: number; readonly left: number; readonly height: number; readonly width: number };
  /** The divider column beside the list, or null when the pane sits below it. */
  readonly split: number | null;
}
export function geometry(areas: number, columns: number, rows: number): Geometry | null {
  if (columns < MIN_COLUMNS || rows < MIN_ROWS) return null;
  const panel = Math.max(1, Math.ceil(areas / 3));
  const top = panel + 1,
    body = rows - panel - 3;
  if (columns >= SIDE_BY_SIDE) {
    const split = Math.floor(columns * 0.42);
    return {
      panel,
      split,
      list: { top, height: body, width: split },
      pane: { top, left: split + 2, height: body, width: columns - split - 3 },
    };
  }
  const list = Math.floor((body - 1) / 2);
  return {
    panel,
    split: null,
    list: { top, height: list, width: columns },
    pane: { top: top + list + 1, left: 1, height: body - list - 1, width: columns - 2 },
  };
}

interface Line {
  readonly text: string;
  readonly role: Role | null;
  /** The offer this line shows, or null for a header. */
  readonly offer: number | null;
}
/** The list's lines: a header per group present, then its offers. */
export function listLines(offers: readonly Offer[]): readonly Line[] {
  const lines: Line[] = [];
  let group: Group | null = null;
  offers.forEach((offer, index) => {
    if (offer.group !== group) {
      group = offer.group;
      lines.push({ text: HEADERS[group], role: 'bold', offer: null });
    }
    lines.push({ text: offer.title, role: offer.disabled === undefined ? null : 'dim', offer: index });
  });
  return lines;
}
/** The first list line to show so the selected offer is visible, starting from `start` and moving as little as it can. */
export function listScroll(offers: readonly Offer[], selected: number, height: number, start: number): number {
  const lines = listLines(offers);
  const at = lines.findIndex((line) => line.offer === selected);
  let first = Math.max(0, Math.min(start, lines.length - height));
  if (at !== -1) {
    // Show a group's header with its first offer when it fits.
    const wanted = at > 0 && lines[at - 1]!.offer === null ? at - 1 : at;
    if (wanted < first) first = wanted;
    if (at >= first + height) first = at - height + 1;
  }
  return Math.max(0, first);
}

/** Words greedily into lines of at most `width` columns; a word longer than a line is cut. */
export function wrap(text: string, width: number, ascii: boolean): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ').filter((part) => part !== '')) {
    const next = line === '' ? word : `${line} ${word}`;
    if (stringWidth(next) <= width) line = next;
    else {
      if (line !== '') lines.push(line);
      line = stringWidth(word) <= width ? word : truncate(word, width, ascii);
    }
  }
  if (line !== '' || lines.length === 0) lines.push(line);
  return lines;
}

function offerSymbol(offer: Offer, state: ConsoleState, ascii: boolean): { text: string; style: CellStyle } {
  if (offer.group === 'more') return { text: ascii ? '.' : '·', style: THEME.muted };
  if (offer.group === 'setup') return { text: statusSymbol('setup', ascii).text, style: THEME.status.setup };
  const failing = offer.answers.some((id) => state.checks.some((row) => row.id === id && row.status === 'fail'));
  const name: SymbolName = failing ? 'error' : 'warning';
  return { text: statusSymbol(name, ascii).text, style: styleForSymbol(name) };
}

interface PaneLine {
  readonly text: string;
  readonly style: CellStyle | null;
  readonly symbol?: { readonly text: string; readonly style: CellStyle };
}

function loadingPane(state: ConsoleState, width: number, ascii: boolean, spinnerTick: number): PaneLine[] {
  const spin = spinnerFrame(spinnerTick, ascii);
  const explanation =
    state.areas.length > 0
      ? 'Showing cached display-only summary while live diagnostics refresh.'
      : 'Running workspace discovery and diagnostics off-thread.';
  return [
    { text: 'REFRESHING', style: THEME.heading },
    { text: `${spin} refreshing…`, style: THEME.accent },
    ...wrap(explanation, width, ascii).map((text) => ({ text, style: null })),
    { text: '', style: null },
    ...wrap('No actions are enabled until fresh checks complete.', width, ascii).map((text) => ({
      text,
      style: THEME.muted,
    })),
  ];
}

function offerPane(offer: Offer | undefined, width: number, ascii: boolean): PaneLine[] {
  if (offer === undefined) return [{ text: 'Nothing to do here.', style: THEME.muted }];
  const out: PaneLine[] = [{ text: 'WHAT THIS DOES', style: THEME.heading }];
  for (const line of wrap(offer.explain, width, ascii)) out.push({ text: line, style: null });
  out.push({ text: '', style: null }, { text: 'RUNS', style: THEME.heading });
  if (offer.disabled !== undefined) out.push({ text: 'nothing: not available', style: THEME.muted });
  else if (offer.view === 'diagnostics') out.push({ text: 'opens the full doctor table here', style: THEME.muted });
  else
    offer.steps.forEach((step, index) => {
      const shown = displayFix(step);
      out.push({ text: offer.steps.length > 1 ? `${index + 1}. ${shown}` : shown, style: THEME.accent });
    });
  if (offer.input !== undefined) out.push({ text: `asks for: ${offer.input.label}`, style: THEME.muted });
  out.push({ text: '', style: null }, { text: 'CHANGES', style: THEME.heading });
  for (const change of offer.changes) out.push({ text: change, style: null });
  return out;
}

function diagnosticsPane(state: ConsoleState, ascii: boolean, loading: boolean, spinnerTick: number): PaneLine[] {
  const width = Math.max(0, ...state.checks.map((row) => stringWidth(row.id)));
  const out: PaneLine[] = [{ text: `DIAGNOSTICS  ${state.checks.length} checks`, style: THEME.heading }];
  if (loading && state.checks.length === 0) {
    out.push({ text: `${spinnerFrame(spinnerTick, ascii)} refreshing…`, style: THEME.accent });
  }
  if (state.repoFailure !== null)
    out.push({ text: `This workspace's ia could not report: ${state.repoFailure}`, style: THEME.status.warn });
  for (const row of state.checks) {
    const name: SymbolName = row.reported ? CHECK_SYMBOL[row.status] : 'unreported';
    const symbol = { text: statusSymbol(name, ascii).text, style: styleForSymbol(name) };
    const id = row.id + ' '.repeat(width - stringWidth(row.id));
    out.push({ text: `${id}  ${FROM[row.from].padEnd(7)}  ${row.detail}`, style: null, symbol });
  }
  return out;
}

const HELP: readonly (readonly [string, string, string])[] = [
  ['↑↓ j k', 'j k', 'move, or scroll the focused pane'],
  ['←→', '<- ->', 'switch focus between list and detail pane'],
  ['pgup/dn', 'pgup/dn', 'scroll the detail pane'],
  ['enter', 'enter', 'run the selected offer: preview, confirm, apply'],
  ['tab', 'tab', 'switch to all workspaces, or back from the diagnostics'],
  ['r', 'r', 'reload the state'],
  ['?', '?', 'this help'],
  ['esc', 'esc', 'back'],
  ['q', 'q', 'quit'],
];
/** In a workspace opened from the all-workspaces table, `q` and Escape on the offers go back to it (contract §1.2). */
const HELP_DRILLED: readonly (readonly [string, string, string])[] = [
  ...HELP.filter(([key]) => key !== 'esc' && key !== 'q'),
  ['esc', 'esc', 'back; from the offers, back to all workspaces'],
  ['q', 'q', 'from the offers, back to all workspaces; elsewhere quit'],
  ['ctrl-c', 'ctrl-c', 'quit'],
];
function helpPane(ascii: boolean, drilled: boolean): PaneLine[] {
  return [
    { text: 'KEYS', style: THEME.heading },
    ...(drilled ? HELP_DRILLED : HELP).map(([unicode, plain, what]) => ({
      text: `${(ascii ? plain : unicode).padEnd(8)} ${what}`,
      style: null,
    })),
  ];
}

function buildRepoPaneLines(
  input: Pick<LayoutInput, 'state' | 'offers' | 'selected' | 'view' | 'drilled' | 'loading' | 'spinnerTick'> & {
    readonly width: number;
    readonly ascii: boolean;
  },
): PaneLine[] {
  if (input.view === 'diagnostics') {
    return diagnosticsPane(input.state, input.ascii, input.loading === true, input.spinnerTick ?? 0);
  }
  if (input.view === 'help') {
    return helpPane(input.ascii, input.drilled === true);
  }
  if (input.loading === true && input.offers.length === 0) {
    return loadingPane(input.state, input.width, input.ascii, input.spinnerTick ?? 0);
  }
  return offerPane(input.offers[input.selected], input.width, input.ascii);
}

/** Pure pane content & viewport heights matching `layoutRepo` exactly, for clamped scrolling in `app.ts`. */
export function repoPaneMetrics(
  input: Pick<
    LayoutInput,
    'state' | 'offers' | 'selected' | 'view' | 'caps' | 'columns' | 'rows' | 'drilled' | 'loading' | 'spinnerTick'
  >,
): PaneMetrics {
  const at = geometry(input.state.areas.length, input.columns, input.rows);
  if (at === null) return { contentHeight: 0, viewportHeight: 0 };
  const lines = buildRepoPaneLines({ ...input, width: at.pane.width, ascii: input.caps.ascii });
  return { contentHeight: lines.length, viewportHeight: at.pane.height };
}

function keyHints(view: View, focusedPane: FocusPane, ascii: boolean, drilled: boolean): readonly KeyHint[] {
  const moveKey = ascii ? 'j/k' : '↑↓';
  if (view === 'diagnostics') {
    return [
      { key: moveKey, label: 'scroll' },
      { key: 'tab', label: 'offers' },
      { key: 'esc', label: 'back' },
      { key: 'q', label: 'quit' },
    ];
  }
  if (view === 'help') {
    return [
      { key: 'esc', label: 'back' },
      { key: 'q', label: 'quit' },
    ];
  }
  if (focusedPane === 'pane') {
    return [
      { key: moveKey, label: 'scroll' },
      { key: ascii ? '<-' : '←', label: 'list' },
      { key: 'r', label: 'refresh' },
      { key: '?', label: 'help' },
      { key: drilled ? 'esc' : 'q', label: drilled ? 'back' : 'quit' },
    ];
  }
  if (drilled) {
    return [
      { key: moveKey, label: 'move' },
      { key: 'enter', label: 'run' },
      { key: 'r', label: 'refresh' },
      { key: '?', label: 'help' },
      { key: 'esc', label: 'back' },
    ];
  }
  return [
    { key: moveKey, label: 'move' },
    { key: 'enter', label: 'run' },
    { key: 'tab', label: 'workspaces' },
    { key: 'r', label: 'refresh' },
    { key: '?', label: 'help' },
    { key: 'q', label: 'quit' },
  ];
}

/**
 * Draws a horizontal divider segment with unmistakable color + non-color focus cues (`focusChromeFor`: heavy `━` / `=`
 * bar with `◆`/`*` marker and `[ACTIVE]` tag when focused, thin `─` / `-` bar when unfocused).
 */
export function drawFocusDivider(
  grid: Grid,
  x: number,
  y: number,
  width: number,
  title: string,
  focused: boolean,
  ascii: boolean,
): void {
  if (width <= 0 || y < 0 || y >= grid.rows) return;
  const chrome = focusChromeFor(focused, ascii);
  grid.putStyled(x, y, chrome.border.horizontal.repeat(width), chrome.borderStyle, width, ascii);
  if (!focused) return;

  const start = x + 2;
  const avail = width - 3;
  if (avail <= 0) return;

  const prefix = chrome.marker !== '' ? ` ${chrome.marker} ${title}` : ` ${title}`;
  const fullTag = chrome.tag !== '' ? ` ${chrome.tag} ` : ' ';
  const fullWidth = stringWidth(prefix) + stringWidth(fullTag);

  if (fullWidth <= avail) {
    const used = grid.putStyled(start, y, prefix, chrome.titleStyle, avail, ascii);
    grid.putStyled(start + used, y, fullTag, chrome.tagStyle, avail - used, ascii);
  } else {
    const compact =
      chrome.marker !== '' && chrome.tag !== ''
        ? ` ${chrome.marker} ${chrome.tag} `
        : ` ${chrome.marker !== '' ? chrome.marker : title} `;
    if (stringWidth(compact) <= avail) {
      grid.putStyled(start, y, compact, chrome.tagStyle, avail, ascii);
    } else if (chrome.marker !== '' && avail >= 3) {
      grid.putStyled(start, y, ` ${chrome.marker} `, chrome.tagStyle, avail, ascii);
    }
  }
}

/** In ASCII mode the console's own punctuation is spelled in ASCII, in data as in its own words. */
const ASCII_FORMS: readonly (readonly [string, string])[] = [
  ['…', '...'],
  ['·', '-'],
  ['→', '->'],
  ['—', '-'],
];
const toAsciiText = (text: string): string => ASCII_FORMS.reduce((out, [from, to]) => out.replaceAll(from, to), text);

/** A grid whose text is spelled for the terminal: unchanged with Unicode, ASCII punctuation with --ascii. */
export function canvas(columns: number, rows: number, ascii: boolean): Grid {
  const grid = new Grid(columns, rows);
  if (!ascii) return grid;
  const put = grid.put.bind(grid);
  const putStyled = grid.putStyled.bind(grid);
  grid.put = (x, y, text, role, maxWidth, flag) => put(x, y, toAsciiText(text), role, maxWidth, flag);
  grid.putStyled = (x, y, text, style, maxWidth, flag) => putStyled(x, y, toAsciiText(text), style, maxWidth, flag);
  return grid;
}

export function layoutRepo(input: LayoutInput): Grid {
  const { state, offers, caps, columns, rows } = input;
  const ascii = caps.ascii;
  const loading = input.loading === true;
  const spinnerTick = input.spinnerTick ?? 0;
  const focusedPane: FocusPane = input.focusedPane ?? (input.view === 'offers' ? 'list' : 'pane');
  const grid = canvas(columns, rows, ascii);
  const at = geometry(state.areas.length, columns, rows);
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

  // The status panel: rows of three cells, each title padded to its column's widest title (or loading banner when empty).
  if (state.areas.length === 0 && loading) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const pillWidth = grid.drawPill(
      1,
      0,
      `${spin} refreshing…`,
      THEME.badge.refreshing,
      ascii,
      Math.min(24, columns - 2),
    );
    grid.putStyled(2 + pillWidth, 0, 'Loading workspace diagnostics…', THEME.muted, columns - 3 - pillWidth, ascii);
  } else {
    const cell = Math.floor((columns - 1) / 3);
    const titleWidth = [0, 1, 2].map((column) =>
      Math.max(0, ...state.areas.filter((_, index) => index % 3 === column).map((area) => stringWidth(area.title))),
    );
    state.areas.forEach((area, index) => {
      const x = 1 + (index % 3) * cell,
        y = Math.floor(index / 3),
        end = x + cell - 1;
      grid.putStyled(x, y, area.title, THEME.heading, end - x, ascii);
      let cursor = x + titleWidth[index % 3]! + 1;
      const symbolName = AREA_SYMBOL[area.status];
      const symbol = statusSymbol(symbolName, ascii);
      cursor += grid.putStyled(cursor, y, symbol.text, styleForSymbol(symbolName), end - cursor, ascii) + 1;
      const summary = area.status === 'absent' ? 'not reported' : area.summary;
      grid.putStyled(cursor, y, summary, area.status === 'absent' ? THEME.muted : null, end - cursor, ascii);
    });
  }

  const paneTitle = input.view === 'diagnostics' ? 'DIAGNOSTICS' : input.view === 'help' ? 'KEYS' : 'DETAILS';
  const horizontal = ascii ? '-' : '─';
  const listFocused = focusedPane === 'list';
  const paneFocused = focusedPane === 'pane';

  // Top divider (focus-aware for side-by-side and stacked layouts).
  if (at.split !== null) {
    drawFocusDivider(grid, 0, at.panel, at.split, 'OFFERS', listFocused, ascii);
    grid.putStyled(at.split, at.panel, ascii ? '+' : '┬', THEME.border, 1, ascii);
    drawFocusDivider(grid, at.split + 1, at.panel, columns - at.split - 1, paneTitle, paneFocused, ascii);
    for (let y = at.list.top; y < at.list.top + at.list.height; y += 1) {
      grid.putStyled(at.split, y, ascii ? '|' : '│', THEME.border, 1, ascii);
    }
  } else {
    drawFocusDivider(grid, 0, at.panel, columns, 'OFFERS', listFocused, ascii);
    drawFocusDivider(grid, 0, at.pane.top - 1, columns, paneTitle, paneFocused, ascii);
  }

  // Bottom divider.
  grid.putStyled(0, rows - 2, horizontal.repeat(columns), THEME.border, undefined, ascii);
  if (at.split !== null) grid.putStyled(at.split, rows - 2, ascii ? '+' : '┴', THEME.border, 1, ascii);

  // The list, in its own viewport.
  if (loading && offers.length === 0) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const limit = at.list.width - 1;
    grid.putStyled(1, at.list.top, `${spin} refreshing…`, THEME.accent, limit - 1, ascii);
    if (at.list.height >= 2) {
      grid.putStyled(1, at.list.top + 1, 'Loading workspace checks…', THEME.muted, limit - 1, ascii);
    }
    if (at.list.height >= 3) {
      grid.putStyled(1, at.list.top + 2, 'Actions unlock when fresh checks finish.', THEME.muted, limit - 1, ascii);
    }
  } else {
    const lines = listLines(offers);
    const first = listScroll(offers, input.selected, at.list.height, input.scroll.list);
    lines.slice(first, first + at.list.height).forEach((line, index) => {
      const y = at.list.top + index,
        limit = at.list.width - 1;
      if (line.offer === null) {
        grid.putStyled(1, y, line.text, listFocused ? THEME.heading : THEME.muted, limit - 1, ascii);
        return;
      }
      const offer = offers[line.offer]!;
      const chosen = line.offer === input.selected;
      const rowBg = chosen && listFocused ? THEME.selection.bg : undefined;
      if (chosen && listFocused) {
        grid.fillRect(0, y, at.list.width, 1, THEME.selection, ' ', ascii);
      }
      const pointerStyle: CellStyle | null = chosen ? (listFocused ? THEME.selection : THEME.selectionInactive) : null;
      grid.putStyled(1, y, chosen ? (ascii ? '>' : '›') : ' ', pointerStyle, 1, ascii);
      const symbol = offerSymbol(offer, state, ascii);
      const symStyle: CellStyle = rowBg !== undefined ? { ...symbol.style, bg: rowBg } : symbol.style;
      const width = grid.putStyled(3, y, symbol.text, symStyle, limit - 3, ascii);
      const textStyle: CellStyle | null = chosen
        ? listFocused
          ? THEME.selection
          : THEME.selectionInactive
        : line.role !== null
          ? ROLE_STYLE[line.role]
          : null;
      grid.putStyled(4 + width, y, line.text, textStyle, limit - 4 - width, ascii);
    });
  }

  // The pane, in its own viewport, with clamped scroll and scrollbar when overflowing.
  const pane = buildRepoPaneLines({
    state,
    offers,
    selected: input.selected,
    view: input.view,
    ...(input.drilled === undefined ? {} : { drilled: input.drilled }),
    loading,
    spinnerTick,
    width: at.pane.width,
    ascii,
  });
  const start = clampScroll(input.scroll.pane, pane.length, at.pane.height);
  pane.slice(start, start + at.pane.height).forEach((line, index) => {
    const y = at.pane.top + index;
    let x = at.pane.left;
    if (line.symbol !== undefined) {
      x += grid.putStyled(x, y, line.symbol.text, line.symbol.style, at.pane.width, ascii) + 1;
    }
    grid.putStyled(x, y, line.text, line.style, at.pane.left + at.pane.width - x, ascii);
  });
  grid.drawScrollbar(columns - 1, at.pane.top, at.pane.height, start, pane.length, at.pane.height, {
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
      hints: keyHints(input.view, focusedPane, ascii, input.drilled === true),
      ...(pasteSuppressed ? { notice: pasteSuppressedText(ascii) } : {}),
      ascii,
    });
  } else {
    const { label, value, error } = input.prompt;
    const cursor = input.prompt.cursor ?? graphemes(value).length;
    drawTextPrompt(grid, rows - 1, {
      label,
      value,
      cursor,
      error,
      pasteSuppressed,
      pasteSuppressedText: pasteSuppressedText(ascii),
      ascii,
      color: caps.color,
    });
  }
  return grid;
}
