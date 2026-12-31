/**
 * Zero-dependency centered modal and live streaming execution drawer overlays rendered onto a `Grid` (Stage B / M2).
 * Every overlay clears its interior opaquely on the transparent terminal canvas background (`fillRect` with null style)
 * so underlying cells never bleed through, frames itself with color + non-color focus borders (`┏━┓`/`╭─╮` Unicode,
 * `+===+` ASCII), sanitizes every string through `Grid`/`sanitize()`, and enforces Decision 2 confirmation copy
 * (explicit `y` or `yes` + `Enter`, never bare `Enter`).
 */
import type { WritesTo } from '../fix.js';
import type { TextBuffer } from './focus.js';
import { clampScroll, maxScrollOffset } from './focus.js';
import type { Grid, Rect } from './grid.js';
import { sanitize } from './grid.js';
import { pasteSuppressedText } from './layout-repo.js';
import type { PaletteCategory, PaletteItem } from './tabs.js';
import type { CellStyle, Theme } from './theme.js';
import { spinnerFrame, THEME } from './theme.js';
import type { BadgeStatus } from './widgets.js';
import { drawStatusBadge, drawTextPrompt } from './widgets.js';
import { graphemes, stringWidth, truncate } from './width.js';

export interface ModalMetrics {
  readonly rect: Rect;
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly clampedOffset: number;
  readonly maxOffset: number;
}

const ASCII_REPLACEMENTS: readonly (readonly [string, string])[] = [
  ['…', '...'],
  ['·', '-'],
  ['→', '->'],
  ['←', '<-'],
  ['—', '-'],
  ['×', 'x'],
];

function formatText(text: string, ascii: boolean): string {
  const clean = sanitize(text, ascii);
  if (!ascii) return clean;
  return ASCII_REPLACEMENTS.reduce((out, [from, to]) => out.replaceAll(from, to), clean);
}

/** Computes a centered modal rectangle clamped safely inside the terminal dimensions (including 80×20). */
export function centeredRect(
  columns: number,
  rows: number,
  maxWidth: number,
  maxHeight: number,
  minMarginX = 2,
  minMarginY = 1,
): Rect {
  const safeCols = Math.max(0, Math.floor(columns));
  const safeRows = Math.max(0, Math.floor(rows));
  const width =
    safeCols <= minMarginX * 2
      ? safeCols
      : Math.max(Math.min(20, safeCols), Math.min(maxWidth, safeCols - minMarginX * 2));
  const height =
    safeRows <= minMarginY * 2
      ? safeRows
      : Math.max(Math.min(8, safeRows), Math.min(maxHeight, safeRows - minMarginY * 2));
  const x = Math.max(0, Math.floor((safeCols - width) / 2));
  const y = Math.max(0, Math.floor((safeRows - height) / 2));
  return { x, y, width, height };
}

/** Formats elapsed execution duration into a compact human-readable string (`ms`, `s`, or `m s`). */
export function formatElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0ms';
  const rounded = Math.round(elapsedMs);
  if (rounded < 1000) return `${rounded}ms`;
  if (rounded < 60_000) return `${(rounded / 1000).toFixed(1)}s`;
  const totalSec = Math.floor(rounded / 1000);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${minutes}m ${seconds}s`;
}

function wrapLine(text: string, width: number, ascii: boolean): string[] {
  const clean = formatText(text, ascii);
  if (width <= 0) return [''];
  if (clean === '') return [''];
  if (stringWidth(clean) <= width) return [clean];

  const indentMatch = /^( +)/.exec(clean);
  const indent = indentMatch !== null ? indentMatch[1]!.slice(0, Math.min(8, Math.floor(width / 4))) : '';
  const body = indent !== '' ? clean.slice(indentMatch![1]!.length) : clean;
  const words = body.split(' ');
  const lines: string[] = [];
  let current = indent;

  const pushHardWrapped = (token: string): void => {
    let part = '';
    let used = 0;
    const budget = Math.max(1, width - stringWidth(indent));
    for (const cluster of graphemes(token)) {
      const w = stringWidth(cluster);
      if (used + w > budget && part !== '') {
        lines.push(indent + part);
        part = cluster;
        used = w;
      } else {
        part += cluster;
        used += w;
      }
    }
    if (part !== '') current = indent + part;
  };

  for (const word of words) {
    if (word === '') continue;
    const candidate = current === indent ? indent + word : `${current} ${word}`;
    if (stringWidth(candidate) <= width) {
      current = candidate;
    } else {
      if (current !== indent) {
        lines.push(current);
        current = indent;
      }
      if (stringWidth(indent + word) <= width) {
        current = indent + word;
      } else {
        pushHardWrapped(word);
      }
    }
  }
  if (current !== indent || lines.length === 0) lines.push(current);
  return lines;
}

function drawInnerDivider(
  grid: Grid,
  rect: Rect,
  y: number,
  label: string | undefined,
  ascii: boolean,
  theme: Theme,
): void {
  const innerWidth = Math.max(0, rect.width - 2);
  if (innerWidth <= 0 || y <= rect.y || y >= rect.y + rect.height - 1) return;
  const ch = ascii ? '-' : '─';
  grid.putStyled(rect.x + 1, y, ch.repeat(innerWidth), theme.border, innerWidth, ascii);
  if (label !== undefined && label !== '' && innerWidth >= 6) {
    const formatted = ` ${formatText(label, ascii)} `;
    grid.putStyled(rect.x + 2, y, formatted, theme.muted, innerWidth - 2, ascii);
  }
}

interface ModalLine {
  readonly text: string;
  readonly style: CellStyle | null;
}

export interface HelpModalOptions {
  readonly scroll?: number | undefined;
  readonly drilled?: boolean | undefined;
  readonly ascii?: boolean | undefined;
  readonly color?: boolean | undefined;
  readonly pasteSuppressed?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

interface HelpRow {
  readonly kind: 'section' | 'entry';
  readonly key?: string;
  readonly asciiKey?: string;
  readonly text: string;
}

function helpRows(drilled: boolean): readonly HelpRow[] {
  const exitRows: readonly HelpRow[] = drilled
    ? [
        { kind: 'entry', key: 'Esc', asciiKey: 'Esc', text: 'Close modal; from workspace view return to Workspaces' },
        { kind: 'entry', key: 'q', asciiKey: 'q', text: 'From workspace view return to Workspaces; elsewhere quit' },
        {
          kind: 'entry',
          key: 'Ctrl-C',
          asciiKey: 'Ctrl-C',
          text: 'Cancel running command or quit console immediately',
        },
      ]
    : [
        { kind: 'entry', key: 'Esc', asciiKey: 'Esc', text: 'Close modal or return focus to the list pane' },
        { kind: 'entry', key: 'q', asciiKey: 'q', text: 'Quit console' },
        {
          kind: 'entry',
          key: 'Ctrl-C',
          asciiKey: 'Ctrl-C',
          text: 'Cancel running command or quit console immediately',
        },
      ];

  return [
    { kind: 'section', text: 'TABS & FOCUS' },
    {
      kind: 'entry',
      key: '1-6',
      asciiKey: '1-6',
      text: 'Jump directly to Overview, Hosts, Kits, Versions, Diagnostics, Workspaces',
    },
    { kind: 'entry', key: '[ ]', asciiKey: '[ ]', text: 'Switch to previous or next tab' },
    {
      kind: 'entry',
      key: '← → / Tab',
      asciiKey: '<- -> / Tab',
      text: 'Switch focus between list and detail pane (Shift+Tab reverses)',
    },
    { kind: 'section', text: 'NAVIGATION & SCROLL' },
    { kind: 'entry', key: '↑ ↓ / j k', asciiKey: 'j k', text: 'Move list selection or scroll the focused pane' },
    {
      kind: 'entry',
      key: 'PgUp/PgDn',
      asciiKey: 'PgUp/PgDn',
      text: 'Scroll the detail or preview pane without moving selection',
    },
    { kind: 'section', text: 'ACTIONS & COMMANDS' },
    {
      kind: 'entry',
      key: '/',
      asciiKey: '/',
      text: 'Open command palette to jump tabs, filter issues, or run actions',
    },
    {
      kind: 'entry',
      key: 'Enter',
      asciiKey: 'Enter',
      text: 'Open inline preview/confirm modal (or open selected workspace)',
    },
    { kind: 'entry', key: 'r', asciiKey: 'r', text: 'Refresh live workspace and host diagnostics' },
    { kind: 'entry', key: '?', asciiKey: '?', text: 'Toggle this keyboard reference' },
    { kind: 'section', text: 'EXIT' },
    ...exitRows,
  ];
}

function buildHelpLines(width: number, ascii: boolean, drilled: boolean, theme: Theme): readonly ModalLine[] {
  const rows = helpRows(drilled);
  const keyColWidth = 12;
  const descWidth = Math.max(8, width - keyColWidth - 1);
  const out: ModalLine[] = [];

  for (const row of rows) {
    if (row.kind === 'section') {
      if (out.length > 0) out.push({ text: '', style: null });
      out.push({ text: row.text, style: theme.heading });
      continue;
    }
    const keyLabel = (ascii ? row.asciiKey! : row.key!).padEnd(keyColWidth);
    const wrapped = wrapLine(row.text, descWidth, ascii);
    wrapped.forEach((part, index) => {
      out.push({
        text: `${index === 0 ? keyLabel : ' '.repeat(keyColWidth)} ${part}`,
        style: null,
      });
    });
  }
  return out;
}

/** Pure viewport & scroll metrics for `drawHelpModal`, enabling exact `scrollBy` clamping in `app.ts`. */
export function helpModalMetrics(
  columns: number,
  rows: number,
  options: Pick<HelpModalOptions, 'drilled' | 'ascii' | 'scroll' | 'theme'> = {},
): ModalMetrics {
  const rect = centeredRect(columns, rows, 74, 20, 2, 1);
  const viewportHeight = Math.max(1, rect.height - 4);
  const contentWidth = Math.max(1, rect.width - 5);
  const lines = buildHelpLines(contentWidth, options.ascii === true, options.drilled === true, options.theme ?? THEME);
  const maxOffset = maxScrollOffset(lines.length, viewportHeight);
  const clampedOffset = clampScroll(options.scroll ?? 0, lines.length, viewportHeight);
  return { rect, contentHeight: lines.length, viewportHeight, clampedOffset, maxOffset };
}

/** Renders the centered `?` keyboard reference modal cleanly over an existing `Grid`. */
export function drawHelpModal(grid: Grid, options: HelpModalOptions = {}): ModalMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const rect = centeredRect(grid.columns, grid.rows, 74, 20, 2, 1);
  if (rect.width < 10 || rect.height < 6) {
    return { rect, contentHeight: 0, viewportHeight: 0, clampedOffset: 0, maxOffset: 0 };
  }

  // Opaque interior clear on transparent terminal canvas so underlying text never bleeds through.
  grid.fillRect(rect.x, rect.y, rect.width, rect.height, null, ' ', ascii);
  grid.drawBox(rect, {
    title: 'KEYBOARD SHORTCUTS',
    rightTitle: 'HELP',
    focused: true,
    ascii,
  });

  const viewportHeight = Math.max(1, rect.height - 4);
  const contentX = rect.x + 2;
  const contentWidth = Math.max(1, rect.width - 5);
  const lines = buildHelpLines(contentWidth, ascii, options.drilled === true, theme);
  const maxOffset = maxScrollOffset(lines.length, viewportHeight);
  const clampedOffset = clampScroll(options.scroll ?? 0, lines.length, viewportHeight);

  const visible = lines.slice(clampedOffset, clampedOffset + viewportHeight);
  visible.forEach((line, index) => {
    const y = rect.y + 1 + index;
    if (line.style === theme.heading) {
      grid.putStyled(contentX, y, line.text, theme.heading, contentWidth, ascii);
    } else {
      const keyPart = line.text.slice(0, 12);
      const rest = line.text.slice(12);
      if (keyPart.trim() !== '') {
        grid.putStyled(contentX, y, keyPart, theme.keyHintKey, Math.min(12, contentWidth), ascii);
        if (contentWidth > 12) {
          grid.putStyled(contentX + 12, y, rest, null, contentWidth - 12, ascii);
        }
      } else {
        grid.putStyled(contentX, y, line.text, null, contentWidth, ascii);
      }
    }
  });

  if (lines.length > viewportHeight) {
    grid.drawScrollbar(
      rect.x + rect.width - 2,
      rect.y + 1,
      viewportHeight,
      clampedOffset,
      lines.length,
      viewportHeight,
      {
        focused: true,
        ascii,
      },
    );
  }

  const dividerY = rect.y + rect.height - 3;
  drawInnerDivider(grid, rect, dividerY, undefined, ascii, theme);
  const footerY = rect.y + rect.height - 2;
  const footerText =
    options.pasteSuppressed === true
      ? pasteSuppressedText(ascii)
      : ascii
        ? 'j/k or PgUp/PgDn scroll | Esc or ? close'
        : '↑↓ / PgUp PgDn scroll · Esc / ? close';
  const footerStyle = options.pasteSuppressed === true ? theme.prompt.pasteSuppressed : theme.muted;
  grid.putStyled(contentX, footerY, footerText, footerStyle, rect.width - 4, ascii);

  return { rect, contentHeight: lines.length, viewportHeight, clampedOffset, maxOffset };
}

export interface PaletteModalOptions {
  readonly query: TextBuffer;
  readonly items: readonly PaletteItem[];
  readonly selected: number;
  readonly scroll?: number | undefined;
  readonly ascii?: boolean | undefined;
  readonly color?: boolean | undefined;
  readonly loading?: boolean | undefined;
  readonly pasteSuppressed?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

const CATEGORY_TAG: Readonly<Record<PaletteCategory, string>> = {
  tab: 'TAB',
  action: 'ACT',
  diagnostic: 'CHK',
  workspace: 'WS',
};

function categoryStyle(category: PaletteCategory, theme: Theme): CellStyle {
  switch (category) {
    case 'tab':
      return theme.brand;
    case 'action':
      return theme.accent;
    case 'diagnostic':
      return theme.status.warn;
    case 'workspace':
      return theme.muted;
  }
}

function clampPaletteWindow(total: number, selected: number, viewportHeight: number, scroll?: number): number {
  if (total <= viewportHeight || viewportHeight <= 0) return 0;
  const clampedSelected = Math.max(0, Math.min(total - 1, Math.trunc(selected)));
  let start = clampScroll(scroll ?? 0, total, viewportHeight);
  if (clampedSelected < start) start = clampedSelected;
  if (clampedSelected >= start + viewportHeight) start = clampedSelected - viewportHeight + 1;
  return clampScroll(start, total, viewportHeight);
}

/** Pure viewport & scroll metrics for `drawPaletteModal`, enabling exact `scrollBy` clamping in `app.ts`. */
export function paletteModalMetrics(
  columns: number,
  rows: number,
  itemCount: number,
  selected = 0,
  scroll = 0,
): ModalMetrics {
  const rect = centeredRect(columns, rows, 76, 18, 2, 1);
  const viewportHeight = Math.max(1, rect.height - 6);
  const total = Math.max(0, Math.floor(itemCount));
  const maxOffset = maxScrollOffset(total, viewportHeight);
  const clampedOffset = clampPaletteWindow(total, selected, viewportHeight, scroll);
  return { rect, contentHeight: total, viewportHeight, clampedOffset, maxOffset };
}

/** Renders the centered `/` command palette modal cleanly over an existing `Grid`. */
export function drawPaletteModal(grid: Grid, options: PaletteModalOptions): ModalMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const color = options.color !== false;
  const rect = centeredRect(grid.columns, grid.rows, 76, 18, 2, 1);
  if (rect.width < 12 || rect.height < 8) {
    return { rect, contentHeight: options.items.length, viewportHeight: 0, clampedOffset: 0, maxOffset: 0 };
  }

  const countBadge = `${options.items.length} ${options.items.length === 1 ? 'match' : 'matches'}`;

  grid.fillRect(rect.x, rect.y, rect.width, rect.height, null, ' ', ascii);
  grid.drawBox(rect, {
    title: 'COMMAND PALETTE',
    rightTitle: countBadge,
    focused: true,
    ascii,
  });

  // Query input row with grapheme cursor
  drawTextPrompt(grid, rect.y + 1, {
    label: '/',
    value: options.query.value,
    cursor: options.query.cursor,
    hint: options.loading === true ? (ascii ? 'refreshing...' : 'refreshing…') : countBadge,
    pasteSuppressed: options.pasteSuppressed === true,
    pasteSuppressedText: pasteSuppressedText(ascii),
    ascii,
    color,
    theme,
    x: rect.x + 2,
    width: Math.max(1, rect.width - 4),
  });

  drawInnerDivider(grid, rect, rect.y + 2, undefined, ascii, theme);

  const listTop = rect.y + 3;
  const viewportHeight = Math.max(1, rect.height - 6);
  const total = options.items.length;
  const maxOffset = maxScrollOffset(total, viewportHeight);
  const selected = total === 0 ? 0 : Math.max(0, Math.min(total - 1, Math.trunc(options.selected)));
  const clampedOffset = clampPaletteWindow(total, selected, viewportHeight, options.scroll);
  const showScrollbar = total > viewportHeight;
  const innerLeft = rect.x + 1;
  const innerWidth = Math.max(1, rect.width - 2 - (showScrollbar ? 1 : 0));
  const contentX = rect.x + 2;
  const contentWidth = Math.max(1, innerWidth - 2);

  if (total === 0) {
    const queryTrimmed = formatText(options.query.value.trim(), ascii);
    const emptyHint =
      queryTrimmed !== ''
        ? `No matches for "${queryTrimmed}". Edit your query or press Esc to close.`
        : options.loading === true
          ? 'Refreshing diagnostics - tab jumps and tracked workspaces appear here.'
          : 'No commands available.';
    const wrapped = wrapLine(emptyHint, contentWidth, ascii);
    wrapped.slice(0, viewportHeight).forEach((line, index) => {
      grid.putStyled(contentX, listTop + index, line, theme.muted, contentWidth, ascii);
    });
  } else {
    const slice = options.items.slice(clampedOffset, clampedOffset + viewportHeight);
    slice.forEach((item, index) => {
      const itemIndex = clampedOffset + index;
      const y = listTop + index;
      const chosen = itemIndex === selected;
      const rowBg = chosen ? theme.selection.bg : undefined;
      const withBg = (style: CellStyle | null): CellStyle | null =>
        rowBg === undefined ? style : style === null ? { bg: rowBg } : { ...style, bg: rowBg };

      if (chosen) {
        grid.fillRect(innerLeft, y, innerWidth, 1, theme.selection, ' ', ascii);
      }

      let x = contentX;
      const rightEdge = contentX + contentWidth;

      // Active cursor marker (unmistakable in both color and NO_COLOR / ASCII)
      x += grid.putStyled(x, y, chosen ? (ascii ? '>' : '›') : ' ', chosen ? theme.selection : null, 1, ascii) + 1;

      // Category tag
      const tag = `[${CATEGORY_TAG[item.category]}]`.padEnd(5);
      x +=
        grid.putStyled(x, y, tag, withBg(categoryStyle(item.category, theme)), Math.max(0, rightEdge - x), ascii) + 1;

      // Optional right-aligned item badge
      let titleLimit = rightEdge;
      if (item.badge !== undefined && item.badge !== '' && rightEdge - x > 14) {
        const badgeText = formatText(item.badge, ascii);
        const badgeFormatted = ascii ? `[${badgeText}]` : `[${badgeText}]`;
        const badgeWidth = Math.min(stringWidth(badgeFormatted), 14);
        const badgeX = rightEdge - badgeWidth;
        if (badgeX > x + 8) {
          grid.putStyled(badgeX, y, badgeFormatted, withBg(theme.muted), badgeWidth, ascii);
          titleLimit = badgeX - 1;
        }
      }

      const cleanTitle = formatText(item.title, ascii);
      const avail = Math.max(0, titleLimit - x);
      const titleBudget =
        item.subtitle !== '' && avail > 20 ? Math.min(stringWidth(cleanTitle), Math.floor(avail * 0.58)) : avail;
      const titleUsed = grid.putStyled(
        x,
        y,
        truncate(cleanTitle, titleBudget, ascii),
        chosen ? theme.selection : null,
        titleBudget,
        ascii,
      );
      x += titleUsed;

      if (item.subtitle !== '' && titleLimit - x >= 4) {
        const sep = ascii ? ' - ' : ' · ';
        x += grid.putStyled(x, y, sep, withBg(theme.muted), titleLimit - x, ascii);
        if (titleLimit > x) {
          grid.putStyled(x, y, formatText(item.subtitle, ascii), withBg(theme.muted), titleLimit - x, ascii);
        }
      }
    });
  }

  if (showScrollbar) {
    grid.drawScrollbar(rect.x + rect.width - 2, listTop, viewportHeight, clampedOffset, total, viewportHeight, {
      focused: true,
      ascii,
    });
  }

  const dividerY = rect.y + rect.height - 3;
  drawInnerDivider(grid, rect, dividerY, undefined, ascii, theme);
  const footerY = rect.y + rect.height - 2;
  const footerText =
    options.pasteSuppressed === true
      ? pasteSuppressedText(ascii)
      : ascii
        ? 'j/k select | Enter run/jump | Esc close'
        : '↑↓ select · Enter run/jump · Esc close';
  const footerStyle = options.pasteSuppressed === true ? theme.prompt.pasteSuppressed : theme.muted;
  grid.putStyled(contentX, footerY, footerText, footerStyle, rect.width - 4, ascii);

  return { rect, contentHeight: total, viewportHeight, clampedOffset, maxOffset };
}

export type ExecutionPhase =
  | 'previewing'
  | 'preview-failed'
  | 'confirming'
  | 'running'
  | 'done'
  | 'failed'
  | 'declined'
  | 'cancelled';

export type ExecutionCopy = 'running' | 'repo' | 'external';

/** Plain data snapshot structurally compatible with `InlineRunSnapshot` from `inline-run.ts`. */
export interface ExecutionModalSnapshot {
  readonly phase: ExecutionPhase;
  readonly offerTitle: string;
  readonly stepIndex: number;
  readonly stepCount: number;
  readonly command: string;
  readonly copy: ExecutionCopy | null;
  readonly cwd?: string | undefined;
  readonly writesTo: WritesTo | null;
  readonly changes: readonly string[];
  readonly previewLines: readonly string[];
  readonly outputLines: readonly string[];
  readonly exitCode: number | null;
  readonly outcome: string | null;
  readonly startedAt?: number | undefined;
  readonly elapsedMs: number;
}

export interface ExecutionModalOptions extends ExecutionModalSnapshot {
  readonly scroll?: number | undefined;
  readonly followTail?: boolean | undefined;
  readonly consent?: TextBuffer | undefined;
  readonly consentError?: string | null | undefined;
  readonly spinnerTick?: number | undefined;
  readonly pasteSuppressed?: boolean | undefined;
  readonly ascii?: boolean | undefined;
  readonly color?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

const COPY_LABELS: Readonly<Record<ExecutionCopy, string>> = {
  running: 'running CLI',
  repo: 'workspace copy',
  external: 'external command',
};

function phaseBadge(
  phase: ExecutionPhase,
  spinnerTick: number,
  ascii: boolean,
): { readonly status: BadgeStatus; readonly label: string } {
  switch (phase) {
    case 'previewing':
      return { status: 'refreshing', label: `${spinnerFrame(spinnerTick, ascii)} PREVIEWING` };
    case 'confirming':
      return { status: 'warn', label: 'CONFIRM WRITE' };
    case 'running':
      return { status: 'info', label: `${spinnerFrame(spinnerTick, ascii)} RUNNING` };
    case 'done':
      return { status: 'ok', label: 'DONE' };
    case 'failed':
      return { status: 'fail', label: 'FAILED' };
    case 'preview-failed':
      return { status: 'fail', label: 'PREVIEW FAILED' };
    case 'declined':
      return { status: 'unknown', label: 'DECLINED' };
    case 'cancelled':
      return { status: 'warn', label: 'CANCELLED' };
  }
}

function buildExecutionLogLines(
  options: ExecutionModalSnapshot & { readonly spinnerTick?: number | undefined },
  width: number,
  ascii: boolean,
  theme: Theme,
): readonly ModalLine[] {
  const out: ModalLine[] = [];
  const pushWrapped = (text: string, style: CellStyle | null): void => {
    for (const wrapped of wrapLine(text, width, ascii)) {
      out.push({ text: wrapped, style });
    }
  };
  const spin = spinnerFrame(options.spinnerTick ?? 0, ascii);
  const stepNum = Math.min(Math.max(1, options.stepCount), Math.max(0, options.stepIndex) + 1);
  const stepTotal = Math.max(1, options.stepCount);

  switch (options.phase) {
    case 'previewing': {
      if (options.previewLines.length === 0) {
        pushWrapped(`${spin} Running read-only preview...`, theme.accent);
      } else {
        for (const line of options.previewLines) pushWrapped(line, null);
      }
      break;
    }
    case 'confirming': {
      if (options.changes.length > 0) {
        const scopeLabel = options.writesTo ?? 'none';
        pushWrapped(`Write scope (${scopeLabel}): ${options.changes.join(', ')}`, theme.heading);
      }
      if (options.cwd !== undefined && options.cwd !== '') {
        pushWrapped(`Directory: ${options.cwd}`, theme.muted);
      }
      if (options.previewLines.length > 0) {
        if (out.length > 0) out.push({ text: '', style: null });
        for (const line of options.previewLines) pushWrapped(line, null);
      } else {
        if (out.length > 0) out.push({ text: '', style: null });
        pushWrapped('No preview step for this operation. Review the exact command and write scope above.', theme.muted);
      }
      break;
    }
    case 'preview-failed': {
      pushWrapped('Preview failed. Confirmation is disabled and no writes were performed.', theme.status.fail);
      if (options.outcome !== null && options.outcome !== '') {
        pushWrapped(options.outcome, theme.status.fail);
      }
      const source = options.previewLines.length > 0 ? options.previewLines : options.outputLines;
      if (source.length > 0) {
        out.push({ text: '', style: null });
        for (const line of source) pushWrapped(line, null);
      }
      break;
    }
    case 'running': {
      if (options.outputLines.length === 0) {
        pushWrapped(`${spin} Running step ${stepNum}/${stepTotal}...`, theme.accent);
      } else {
        for (const line of options.outputLines) pushWrapped(line, null);
      }
      break;
    }
    case 'done':
    case 'failed':
    case 'declined':
    case 'cancelled': {
      const source = options.outputLines.length > 0 ? options.outputLines : options.previewLines;
      for (const line of source) pushWrapped(line, null);
      if (options.outcome !== null && options.outcome !== '') {
        if (out.length > 0) out.push({ text: '', style: null });
        const style =
          options.phase === 'done'
            ? theme.status.ok
            : options.phase === 'failed'
              ? theme.status.fail
              : options.phase === 'cancelled'
                ? theme.status.warn
                : theme.muted;
        pushWrapped(options.outcome, style);
      } else if (out.length === 0) {
        const fallback =
          options.phase === 'declined'
            ? 'Operation declined. No writes were performed.'
            : options.phase === 'cancelled'
              ? 'Operation cancelled.'
              : options.phase === 'done'
                ? 'Operation completed.'
                : 'Operation failed.';
        pushWrapped(fallback, theme.muted);
      }
      break;
    }
  }
  return out;
}

function executionRect(columns: number, rows: number): Rect {
  const maxW = Math.min(96, Math.max(76, columns - 4));
  const maxH = Math.min(24, Math.max(18, rows - 2));
  return centeredRect(columns, rows, maxW, maxH, 2, 1);
}

/** Pure viewport & scroll metrics for `drawExecutionModal`, enabling exact `scrollBy` clamping in `app.ts`. */
export function executionModalMetrics(columns: number, rows: number, options: ExecutionModalOptions): ModalMetrics {
  const rect = executionRect(columns, rows);
  const footerRows = options.phase === 'confirming' ? 4 : 3;
  const headerRows = 5; // top border + status + command + scope + section divider
  const viewportHeight = Math.max(1, rect.height - headerRows - footerRows);
  const contentWidth = Math.max(1, rect.width - 5);
  const lines = buildExecutionLogLines(options, contentWidth, options.ascii === true, options.theme ?? THEME);
  const maxOffset = maxScrollOffset(lines.length, viewportHeight);
  const clampedOffset =
    options.followTail === true ? maxOffset : clampScroll(options.scroll ?? 0, lines.length, viewportHeight);
  return { rect, contentHeight: lines.length, viewportHeight, clampedOffset, maxOffset };
}

/**
 * Renders the unified inline Preview/Confirm modal & Live Streaming Execution Drawer onto `grid`.
 * Enforces Decision 2: during `'confirming'`, always prompts for explicit `y` or `yes` + `Enter` and NEVER suggests
 * bare `Enter` confirms; during `'preview-failed'`, confirmation is never rendered.
 */
export function drawExecutionModal(grid: Grid, options: ExecutionModalOptions): ModalMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const color = options.color !== false;
  const rect = executionRect(grid.columns, grid.rows);
  if (rect.width < 20 || rect.height < 10) {
    return { rect, contentHeight: 0, viewportHeight: 0, clampedOffset: 0, maxOffset: 0 };
  }

  const stepTotal = Math.max(1, options.stepCount);
  const stepNum = Math.min(stepTotal, Math.max(0, options.stepIndex) + 1);
  const stepBadge = `Step ${stepNum}/${stepTotal}`;

  grid.fillRect(rect.x, rect.y, rect.width, rect.height, null, ' ', ascii);
  grid.drawBox(rect, {
    title: formatText(options.offerTitle, ascii),
    rightTitle: stepBadge,
    focused: true,
    ascii,
  });

  const contentX = rect.x + 2;
  const innerRight = rect.x + rect.width - 2;
  const headerWidth = Math.max(1, innerRight - contentX);
  const sep = ascii ? ' | ' : ' · ';

  // Row 1 inside modal: semantic phase badge + step/exit/elapsed metadata
  const statusY = rect.y + 1;
  const badge = phaseBadge(options.phase, options.spinnerTick ?? 0, ascii);
  let x = contentX;
  x += drawStatusBadge(grid, x, statusY, { status: badge.status, label: badge.label, ascii, theme }) + 1;

  const metaParts: string[] = [];
  if (stepTotal > 1 || options.phase === 'running') metaParts.push(stepBadge);
  if (options.exitCode !== null) metaParts.push(`exit ${options.exitCode}`);
  if (options.phase === 'previewing' || options.phase === 'running' || options.elapsedMs > 0) {
    metaParts.push(formatElapsed(options.elapsedMs));
  }
  if (metaParts.length > 0 && innerRight > x) {
    grid.putStyled(x, statusY, metaParts.join(sep), theme.muted, innerRight - x, ascii);
  }

  // Row 2 inside modal: exact command in accent (cyan/teal)
  const cmdY = rect.y + 2;
  const cmdLabel = 'Command: ';
  const cmdLabelUsed = grid.putStyled(contentX, cmdY, cmdLabel, theme.heading, headerWidth, ascii);
  if (headerWidth > cmdLabelUsed) {
    grid.putStyled(
      contentX + cmdLabelUsed,
      cmdY,
      formatText(options.command, ascii),
      theme.accent,
      headerWidth - cmdLabelUsed,
      ascii,
    );
  }

  // Row 3 inside modal: target copy, write scope, and concise changes summary
  const scopeY = rect.y + 3;
  const changesText = options.changes.length > 0 ? options.changes.join(', ') : 'writes nothing';
  const copyLabel = options.copy === null ? 'none' : COPY_LABELS[options.copy];
  const writesLabel = options.writesTo ?? 'none';
  const scopeLine = `Copy: ${copyLabel}${sep}Writes: ${writesLabel}${sep}${changesText}`;
  grid.putStyled(contentX, scopeY, formatText(scopeLine, ascii), theme.muted, headerWidth, ascii);

  // Row 4 inside modal: log viewport divider
  const sectionLabel =
    options.phase === 'previewing' || options.phase === 'confirming' || options.phase === 'preview-failed'
      ? 'PREVIEW OUTPUT'
      : 'OUTPUT';
  drawInnerDivider(grid, rect, rect.y + 4, sectionLabel, ascii, theme);

  // Scrollable log viewport
  const logTop = rect.y + 5;
  const footerRows = options.phase === 'confirming' ? 4 : 3;
  const viewportHeight = Math.max(1, rect.height - 5 - footerRows);
  const contentWidth = Math.max(1, rect.width - 5);
  const lines = buildExecutionLogLines(options, contentWidth, ascii, theme);
  const maxOffset = maxScrollOffset(lines.length, viewportHeight);
  const clampedOffset =
    options.followTail === true ? maxOffset : clampScroll(options.scroll ?? 0, lines.length, viewportHeight);

  const visible = lines.slice(clampedOffset, clampedOffset + viewportHeight);
  visible.forEach((line, index) => {
    grid.putStyled(contentX, logTop + index, line.text, line.style, contentWidth, ascii);
  });

  if (lines.length > viewportHeight) {
    grid.drawScrollbar(rect.x + rect.width - 2, logTop, viewportHeight, clampedOffset, lines.length, viewportHeight, {
      focused: true,
      ascii,
    });
  }

  // Footer area (phase-specific, Decision 2 compliant)
  const footerDividerY = rect.y + rect.height - footerRows;
  drawInnerDivider(grid, rect, footerDividerY, undefined, ascii, theme);

  if (options.phase === 'confirming') {
    const promptY = footerDividerY + 1;
    const consent = options.consent ?? { value: '', cursor: 0 };
    drawTextPrompt(grid, promptY, {
      label: 'Confirm',
      value: consent.value,
      cursor: consent.cursor,
      error: options.consentError ?? null,
      hint: 'y or yes + Enter',
      pasteSuppressed: options.pasteSuppressed === true,
      pasteSuppressedText: pasteSuppressedText(ascii),
      ascii,
      color,
      theme,
      x: contentX,
      width: headerWidth,
    });

    const hintY = footerDividerY + 2;
    const confirmHint =
      options.pasteSuppressed === true
        ? pasteSuppressedText(ascii)
        : ascii
          ? 'Type y or yes + Enter to apply | Esc cancel | j/k scroll'
          : 'Type y or yes + Enter to apply · Esc cancel · ↑↓ scroll';
    grid.putStyled(
      contentX,
      hintY,
      confirmHint,
      options.pasteSuppressed === true ? theme.prompt.pasteSuppressed : theme.muted,
      headerWidth,
      ascii,
    );
  } else {
    const hintY = footerDividerY + 1;
    let footerHint: string;
    if (options.pasteSuppressed === true) {
      footerHint = pasteSuppressedText(ascii);
    } else if (options.phase === 'previewing' || options.phase === 'running') {
      footerHint = ascii ? 'j/k or PgUp/PgDn scroll | Ctrl-C cancel' : '↑↓ / PgUp PgDn scroll · Ctrl-C cancel';
    } else {
      footerHint = ascii
        ? 'Enter/Esc close | s print log to scrollback | j/k scroll'
        : 'Enter/Esc close · s print log to scrollback · ↑↓ scroll';
    }
    grid.putStyled(
      contentX,
      hintY,
      footerHint,
      options.pasteSuppressed === true ? theme.prompt.pasteSuppressed : theme.muted,
      headerWidth,
      ascii,
    );
  }

  return { rect, contentHeight: lines.length, viewportHeight, clampedOffset, maxOffset };
}
