/**
 * The console's in-memory frame: a grid of cells, one grapheme cluster each, a wide cluster filling its cell and a
 * continuation. Everything drawn goes through cell writes that run `sanitize()`, which is the one place untrusted text
 * (paths, details, remedies, another program's output) meets the terminal: every C0 and C1 control character, ESC
 * included, becomes U+FFFD (ASCII `?`), a tab or line break becomes a space, and text is cut to its column, never
 * wrapped.
 */
import type { Role } from '../render.js';
import type { BorderChars, CellStyle, ColorTier } from './theme.js';
import { focusChromeFor, hasCellStyle, SGR_RESET, sgrFor, THEME } from './theme.js';
import { clusterWidth, graphemes, stringWidth, truncate } from './width.js';

export interface Cell {
  /** One grapheme cluster; empty for the continuation of a wide cell. */
  readonly text: string;
  /** 0 marks the continuation of the wide cell to its left. */
  readonly width: 1 | 2 | 0;
  readonly role: Role | null;
  /** Optional rich style (foreground/background/attributes) rendered according to the active ColorTier. */
  readonly style?: CellStyle | null | undefined;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BoxOptions {
  readonly title?: string | undefined;
  readonly rightTitle?: string | undefined;
  readonly focused?: boolean | undefined;
  readonly ascii?: boolean | undefined;
  /** Override border characters (defaults to rounded `╭─╮│╰─╯` unfocused, heavy `┏━┓┃┗━┛` focused; ASCII `+---+` / `+===+`). */
  readonly border?: BorderChars | undefined;
  readonly borderStyle?: CellStyle | null | undefined;
  readonly titleStyle?: CellStyle | null | undefined;
  /** Optional interior fill style cleared inside the border. */
  readonly fillStyle?: CellStyle | null | undefined;
  /** Emit non-color focus marker + `[ACTIVE]` tag when `focused` is true (defaults to true). */
  readonly focusIndicator?: boolean | undefined;
}

export interface ScrollbarOptions {
  readonly focused?: boolean | undefined;
  readonly ascii?: boolean | undefined;
  readonly trackStyle?: CellStyle | null | undefined;
  readonly thumbStyle?: CellStyle | null | undefined;
  /** Draw the scrollbar even when content fits in the viewport (defaults to false). */
  readonly alwaysShow?: boolean | undefined;
}

const BLANK: Cell = { text: ' ', width: 1, role: null, style: null };
const ROLE_SGR: Readonly<Record<Role, string>> = {
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
};

/** Control characters out, so no escape sequence carried by data can reach the terminal. */
export function sanitize(text: string, ascii = false): string {
  let out = '';
  for (const character of text) {
    const point = character.codePointAt(0)!;
    if (point === 0x09 || point === 0x0a || point === 0x0d) out += ' ';
    else if (point < 0x20 || (point >= 0x7f && point <= 0x9f)) out += ascii ? '?' : '\uFFFD';
    else out += character;
  }
  return out;
}

export class Grid {
  readonly columns: number;
  readonly rows: number;
  private readonly cells: Cell[][];
  constructor(columns: number, rows: number) {
    this.columns = Math.max(0, columns);
    this.rows = Math.max(0, rows);
    this.cells = Array.from({ length: this.rows }, () => Array.from({ length: this.columns }, () => BLANK));
  }
  /** Reads the cell at `(x, y)`, or `undefined` when out of bounds. */
  cellAt(x: number, y: number): Cell | undefined {
    return this.cells[y]?.[x];
  }
  /** Writes `text` at (x, y), cut to `maxWidth` and the grid's edge; returns the columns written. */
  put(x: number, y: number, text: string, role: Role | null = null, maxWidth?: number, ascii = false): number {
    return this.write(x, y, text, role, null, maxWidth, ascii);
  }
  /** Writes `text` at (x, y) with a `CellStyle`, cut to `maxWidth` and the grid's edge; returns the columns written. */
  putStyled(
    x: number,
    y: number,
    text: string,
    cellStyle: CellStyle | null = null,
    maxWidth?: number,
    ascii = false,
  ): number {
    return this.write(x, y, text, null, cellStyle, maxWidth, ascii);
  }
  /** Fills a rectangle with a sanitized character (default `' '`) and optional `CellStyle`. */
  fillRect(
    x: number,
    y: number,
    width: number,
    height: number,
    cellStyle: CellStyle | null = null,
    char = ' ',
    ascii = false,
  ): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.columns, Math.floor(x + width));
    const y1 = Math.min(this.rows, Math.floor(y + height));
    if (x1 <= x0 || y1 <= y0) return;

    const clean = sanitize(char, ascii);
    const first = graphemes(clean).find((cluster) => clusterWidth(cluster) > 0) ?? ' ';
    const glyphWidth = clusterWidth(first) === 2 ? 2 : 1;
    const style = cellStyle ?? null;

    for (let row = y0; row < y1; row += 1) {
      let col = x0;
      while (col < x1) {
        if (glyphWidth === 2 && col + 1 < x1) {
          this.set(col, row, { text: first, width: 2, role: null, style });
          this.set(col + 1, row, { text: '', width: 0, role: null, style });
          col += 2;
        } else {
          this.set(col, row, { text: glyphWidth === 2 ? ' ' : first, width: 1, role: null, style });
          col += 1;
        }
      }
    }
  }
  /**
   * Draws a framed box (`╭─╮│╰─╯` rounded Unicode or `+---+` ASCII when unfocused; heavy `┏━┓┃┗━┛` or `+===+` plus
   * filled marker and `[ACTIVE]` tag when focused) with optional title and interior fill.
   */
  drawBox(rect: Rect, options: BoxOptions = {}): void {
    const x = Math.floor(rect.x);
    const y = Math.floor(rect.y);
    const width = Math.floor(rect.width);
    const height = Math.floor(rect.height);
    if (width < 2 || height < 2) return;

    const ascii = options.ascii === true;
    const focused = options.focused === true;
    const chrome = focusChromeFor(focused, ascii);
    const border = options.border ?? chrome.border;
    const borderStyle = options.borderStyle !== undefined ? options.borderStyle : chrome.borderStyle;
    const titleStyle = options.titleStyle !== undefined ? options.titleStyle : chrome.titleStyle;
    const showFocus = focused && options.focusIndicator !== false;

    if (options.fillStyle !== undefined && options.fillStyle !== null && width > 2 && height > 2) {
      this.fillRect(x + 1, y + 1, width - 2, height - 2, options.fillStyle, ' ', ascii);
    }

    const right = x + width - 1;
    const bottom = y + height - 1;
    const innerSpan = Math.max(0, width - 2);
    const horizontalLine = border.horizontal.repeat(innerSpan);

    // Top and bottom borders
    this.putStyled(x, y, border.topLeft, borderStyle, 1, ascii);
    if (innerSpan > 0) this.putStyled(x + 1, y, horizontalLine, borderStyle, innerSpan, ascii);
    this.putStyled(right, y, border.topRight, borderStyle, 1, ascii);

    this.putStyled(x, bottom, border.bottomLeft, borderStyle, 1, ascii);
    if (innerSpan > 0) this.putStyled(x + 1, bottom, horizontalLine, borderStyle, innerSpan, ascii);
    this.putStyled(right, bottom, border.bottomRight, borderStyle, 1, ascii);

    // Left and right verticals
    for (let row = y + 1; row < bottom; row += 1) {
      this.putStyled(x, row, border.vertical, borderStyle, 1, ascii);
      this.putStyled(right, row, border.vertical, borderStyle, 1, ascii);
    }

    // Top border labels: optional title (with focus marker) on left and `[ACTIVE]` / rightTitle on right.
    const labelStart = x + 2;
    const labelEnd = right - 1;
    const avail = labelEnd - labelStart;
    if (avail <= 0) return;

    const cleanTitle = options.title !== undefined && options.title !== '' ? sanitize(options.title, ascii) : '';
    const cleanRight =
      options.rightTitle !== undefined && options.rightTitle !== '' ? sanitize(options.rightTitle, ascii) : '';
    const activeTag = showFocus && chrome.tag !== '' ? chrome.tag : '';
    const marker = showFocus && chrome.marker !== '' ? chrome.marker : '';

    const leftText = cleanTitle !== '' ? ` ${marker !== '' ? `${marker} ` : ''}${cleanTitle} ` : '';
    const rightCandidates: string[] = [];
    if (cleanRight !== '' && activeTag !== '') rightCandidates.push(` ${cleanRight} ${activeTag} `);
    if (activeTag !== '') rightCandidates.push(` ${activeTag} `);
    if (cleanRight !== '') rightCandidates.push(` ${cleanRight} `);
    if (cleanTitle === '' && marker !== '') rightCandidates.push(` ${marker} `);

    const leftIdeal = stringWidth(leftText);
    const minLeft = leftText === '' ? 0 : Math.min(leftIdeal, Math.max(4, Math.floor(avail / 2)));
    let chosenRight = '';
    for (const candidate of rightCandidates) {
      const needed = stringWidth(candidate);
      const gap = leftText !== '' ? 1 : 0;
      if (needed + gap + minLeft <= avail) {
        chosenRight = candidate;
        break;
      }
    }

    const rightWidth = stringWidth(chosenRight);
    if (chosenRight !== '') {
      const rightStyle = activeTag !== '' && chosenRight.includes(activeTag) ? chrome.tagStyle : THEME.muted;
      this.putStyled(labelEnd - rightWidth, y, chosenRight, rightStyle, rightWidth, ascii);
    }
    if (leftText !== '') {
      const leftBudget = avail - (rightWidth > 0 ? rightWidth + 1 : 0);
      if (leftBudget > 0) this.putStyled(labelStart, y, leftText, titleStyle, leftBudget, ascii);
    }
  }
  /**
   * Draws a vertical scrollbar along column `x` from `y` for `height` rows.
   * Returns `true` when drawn and `false` when hidden because content fits in the viewport.
   */
  drawScrollbar(
    x: number,
    y: number,
    height: number,
    offset: number,
    contentHeight: number,
    viewportHeight: number,
    options: ScrollbarOptions = {},
  ): boolean {
    const col = Math.floor(x);
    const top = Math.floor(y);
    const rows = Math.floor(height);
    if (rows <= 0 || col < 0 || col >= this.columns) return false;

    const overflowing = viewportHeight > 0 && contentHeight > viewportHeight;
    if (!overflowing && options.alwaysShow !== true) return false;

    const ascii = options.ascii === true;
    const focused = options.focused === true;
    const trackChar = ascii ? '|' : '│';
    const thumbChar = ascii ? '#' : focused ? '█' : '┃';
    const trackStyle = options.trackStyle !== undefined ? options.trackStyle : THEME.scrollbar.track;
    const thumbStyle =
      options.thumbStyle !== undefined
        ? options.thumbStyle
        : focused
          ? THEME.scrollbar.thumbFocused
          : THEME.scrollbar.thumb;

    let thumbStart = 0;
    let thumbSize = rows;
    if (overflowing) {
      const maxOffset = Math.max(1, contentHeight - viewportHeight);
      const clampedOffset = Math.max(0, Math.min(offset, maxOffset));
      thumbSize = Math.max(1, Math.min(rows, Math.round((viewportHeight / contentHeight) * rows)));
      const travel = rows - thumbSize;
      thumbStart = travel === 0 ? 0 : Math.round((clampedOffset / maxOffset) * travel);
    }

    for (let i = 0; i < rows; i += 1) {
      const row = top + i;
      if (row < 0 || row >= this.rows) continue;
      const isThumb = i >= thumbStart && i < thumbStart + thumbSize;
      this.putStyled(col, row, isThumb ? thumbChar : trackChar, isThumb ? thumbStyle : trackStyle, 1, ascii);
    }
    return true;
  }
  /** Draws a compact pill/badge (` text ` in Unicode, `[text]` in ASCII) and returns columns written. */
  drawPill(
    x: number,
    y: number,
    text: string,
    cellStyle: CellStyle | null = null,
    ascii = false,
    maxWidth?: number,
  ): number {
    const clean = sanitize(text, ascii);
    const label = ascii ? `[${clean}]` : ` ${clean} `;
    return this.putStyled(x, y, label, cellStyle, maxWidth, ascii);
  }
  private write(
    x: number,
    y: number,
    text: string,
    role: Role | null,
    cellStyle: CellStyle | null,
    maxWidth: number | undefined,
    ascii: boolean,
  ): number {
    if (y < 0 || y >= this.rows || x < 0 || x >= this.columns) return 0;
    const room = Math.min(maxWidth ?? Number.POSITIVE_INFINITY, this.columns - x);
    if (room <= 0) return 0;
    const fitted = truncate(sanitize(text, ascii), room, ascii);
    let column = x;
    for (const cluster of graphemes(fitted)) {
      const width = clusterWidth(cluster);
      if (width === 0) continue;
      if (column + width > x + room) {
        // A wide cluster that does not fit in the last column is a space, never half a character.
        this.set(column, y, { text: ' ', width: 1, role, style: cellStyle });
        column += 1;
        break;
      }
      this.set(column, y, { text: cluster, width, role, style: cellStyle });
      if (width === 2) this.set(column + 1, y, { text: '', width: 0, role, style: cellStyle });
      column += width;
    }
    return column - x;
  }
  private set(x: number, y: number, cell: Cell): void {
    const row = this.cells[y]!;
    const old = row[x]!;
    // Never leave half a wide character behind: blank the partner of a wide cell this one overwrites.
    if (old.width === 0 && cell.width !== 0 && x > 0 && row[x - 1]!.width === 2) row[x - 1] = BLANK;
    if (old.width === 2 && cell.width !== 2 && x + 1 < this.columns && row[x + 1]!.width === 0) row[x + 1] = BLANK;
    row[x] = cell;
  }
  /** One row as written: styled runs when `color` is on, trailing unstyled blank cells dropped. */
  row(y: number, color: boolean, tier?: ColorTier): string {
    const row = this.cells[y] ?? [];
    const effectiveTier: ColorTier = !color ? 'none' : (tier ?? '16');
    let end = row.length;
    while (
      end > 0 &&
      row[end - 1]!.text === ' ' &&
      row[end - 1]!.role === null &&
      (effectiveTier === 'none' || !hasCellStyle(row[end - 1]!.style))
    ) {
      end -= 1;
    }
    let out = '';
    let run = '';
    let open = '';
    const flush = (): void => {
      if (run === '') return;
      out += open === '' ? run : `${open}${run}${SGR_RESET}`;
      run = '';
    };
    for (const cell of row.slice(0, end)) {
      if (cell.width === 0) continue;
      const nextOpen =
        effectiveTier === 'none'
          ? ''
          : cell.style !== null && cell.style !== undefined
            ? sgrFor(cell.style, effectiveTier)
            : cell.role !== null
              ? ROLE_SGR[cell.role]
              : '';
      if (nextOpen !== open) {
        flush();
        open = nextOpen;
      }
      run += cell.text;
    }
    flush();
    return out;
  }
  /** The plain text of every row, for golden frames. */
  lines(): string[] {
    return Array.from({ length: this.rows }, (_, y) => this.row(y, false).trimEnd());
  }
}
