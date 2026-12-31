/**
 * Composable zero-dependency console widgets drawn onto a `Grid` using the InventArch Instrument `Theme`:
 * header bars, status badges, key hint bars, cursor-aware horizontally scrolling text prompts (with validation error
 * and paste-suppressed status indicators), and framed scrollable panes with focus cues and scrollbars.
 */
import type { Grid, Rect } from './grid.js';
import { sanitize } from './grid.js';
import type { BorderChars, CellStyle, Theme } from './theme.js';
import { THEME } from './theme.js';
import { clusterWidth, graphemes, stringWidth, truncate } from './width.js';

export type BadgeStatus = 'ok' | 'warn' | 'fail' | 'info' | 'unknown' | 'refreshing';

const DEFAULT_BADGE_LABELS: Readonly<Record<BadgeStatus, string>> = {
  ok: 'OK',
  warn: 'WARN',
  fail: 'FAIL',
  info: 'INFO',
  unknown: '?',
  refreshing: 'REFRESHING',
};

export interface StatusBadgeOptions {
  readonly status: BadgeStatus;
  readonly label?: string | undefined;
  readonly ascii?: boolean | undefined;
  readonly maxWidth?: number | undefined;
  readonly theme?: Theme | undefined;
}

/** Draws a semantic status badge pill at `(x, y)` and returns the display columns written. */
export function drawStatusBadge(grid: Grid, x: number, y: number, options: StatusBadgeOptions): number {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const label = options.label ?? DEFAULT_BADGE_LABELS[options.status];
  return grid.drawPill(x, y, label, theme.badge[options.status], ascii, options.maxWidth);
}

export interface HeaderBarOptions {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly meta?: string | undefined;
  readonly badge?: { readonly status: BadgeStatus; readonly label?: string | undefined } | undefined;
  readonly ascii?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

/** Draws a full-width top header bar with brand title, optional subtitle, metadata and right-aligned status badge. */
export function drawHeaderBar(grid: Grid, y: number, options: HeaderBarOptions): void {
  if (y < 0 || y >= grid.rows || grid.columns <= 0) return;
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const barStyle = theme.headerBar;
  const subtitleStyle: CellStyle = { ...barStyle, bold: false };
  const metaStyle: CellStyle = {
    ...barStyle,
    bold: false,
    ...(theme.headerMeta.fg !== undefined ? { fg: theme.headerMeta.fg } : {}),
  };

  grid.fillRect(0, y, grid.columns, 1, barStyle, ' ', ascii);

  const rightMargin = grid.columns >= 4 ? 1 : 0;
  let rightEdge = grid.columns - rightMargin;
  const minLeft = Math.min(12, Math.floor(grid.columns / 2));

  // Place right-aligned badge first when space allows.
  if (options.badge !== undefined) {
    const label = sanitize(options.badge.label ?? DEFAULT_BADGE_LABELS[options.badge.status], ascii);
    const pillWidth = stringWidth(ascii ? `[${label}]` : ` ${label} `);
    if (rightEdge - pillWidth - 2 >= minLeft) {
      drawStatusBadge(grid, rightEdge - pillWidth, y, {
        status: options.badge.status,
        ...(options.badge.label !== undefined ? { label: options.badge.label } : {}),
        ascii,
        maxWidth: pillWidth,
        theme,
      });
      rightEdge -= pillWidth + 1;
    }
  }

  // Place optional metadata just left of the badge.
  if (options.meta !== undefined && options.meta !== '') {
    const cleanMeta = sanitize(options.meta, ascii);
    const metaWidth = stringWidth(cleanMeta);
    if (rightEdge - metaWidth - 2 >= minLeft) {
      grid.putStyled(rightEdge - metaWidth, y, cleanMeta, metaStyle, metaWidth, ascii);
      rightEdge -= metaWidth + 2;
    }
  }

  // Place brand title + optional subtitle on the left within remaining columns.
  const leftStart = grid.columns >= 4 ? 1 : 0;
  const leftBudget = Math.max(0, rightEdge - leftStart);
  if (leftBudget <= 0) return;

  const titleUsed = grid.putStyled(leftStart, y, options.title, barStyle, leftBudget, ascii);
  if (options.subtitle !== undefined && options.subtitle !== '') {
    const sep = ascii ? ' | ' : ' · ';
    const remaining = leftBudget - titleUsed - sep.length;
    if (remaining >= 3) {
      grid.putStyled(leftStart + titleUsed, y, sep, subtitleStyle, sep.length, ascii);
      grid.putStyled(leftStart + titleUsed + sep.length, y, options.subtitle, subtitleStyle, remaining, ascii);
    }
  }
}

export interface KeyHint {
  readonly key: string;
  readonly label: string;
}

export interface KeyBarOptions {
  readonly hints: readonly KeyHint[];
  /** Optional status notice shown right-aligned (e.g. paste-suppressed warning or transient message). */
  readonly notice?: string | undefined;
  readonly noticeStyle?: CellStyle | null | undefined;
  readonly ascii?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

/** Draws a single-row key hint bar with bold key caps, muted labels, and an optional right-aligned notice. */
export function drawKeyBar(grid: Grid, y: number, options: KeyBarOptions): void {
  if (y < 0 || y >= grid.rows || grid.columns <= 0) return;
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  grid.fillRect(0, y, grid.columns, 1, null, ' ', ascii);

  const margin = grid.columns >= 4 ? 1 : 0;
  let limitX = grid.columns - margin;

  if (options.notice !== undefined && options.notice !== '') {
    const cleanNotice = sanitize(options.notice, ascii);
    const noticeStyle = options.noticeStyle ?? theme.prompt.pasteSuppressed;
    const pillForm = noticeStyle.bg !== undefined;
    const renderedWidth = pillForm
      ? stringWidth(ascii ? `[${cleanNotice}]` : ` ${cleanNotice} `)
      : stringWidth(cleanNotice);
    const maxNotice = Math.max(0, grid.columns - margin * 2);
    const drawWidth = Math.min(renderedWidth, maxNotice);
    if (drawWidth > 0) {
      const noticeX = grid.columns - margin - drawWidth;
      if (pillForm) grid.drawPill(noticeX, y, cleanNotice, noticeStyle, ascii, drawWidth);
      else grid.putStyled(noticeX, y, cleanNotice, noticeStyle, drawWidth, ascii);
      limitX = Math.max(margin, noticeX - 2);
    }
  }

  const sep = ascii ? ' | ' : ' · ';
  let x = margin;
  options.hints.forEach((hint, index) => {
    if (x >= limitX) return;
    const cleanKey = sanitize(hint.key, ascii);
    const cleanLabel = sanitize(hint.label, ascii);
    const hintWidth = stringWidth(cleanKey) + 1 + stringWidth(cleanLabel);
    const prefixWidth = index === 0 ? 0 : sep.length;

    if (index > 0 && x + prefixWidth + hintWidth > limitX) return;
    if (index > 0) {
      x += grid.putStyled(x, y, sep, theme.muted, limitX - x, ascii);
    }
    const keyWritten = grid.putStyled(x, y, cleanKey, theme.keyHintKey, limitX - x, ascii);
    x += keyWritten;
    if (x + 1 < limitX && cleanLabel !== '') {
      x += 1;
      x += grid.putStyled(x, y, cleanLabel, theme.keyHintLabel, limitX - x, ascii);
    }
  });
}

export interface TextPromptOptions {
  readonly label: string;
  readonly value: string;
  /** Grapheme-cluster cursor index in `[0, graphemes(value).length]`. */
  readonly cursor: number;
  readonly error?: string | null | undefined;
  readonly hint?: string | undefined;
  /** True while `KeyDecoder.isPasteSuppressed()` is active (Decision 1). */
  readonly pasteSuppressed?: boolean | undefined;
  readonly pasteSuppressedText?: string | undefined;
  readonly ascii?: boolean | undefined;
  /** Whether color output is active; when false, an explicit non-color caret marks mid-string cursor positions. */
  readonly color?: boolean | undefined;
  readonly theme?: Theme | undefined;
  readonly x?: number | undefined;
  readonly width?: number | undefined;
}

export interface TextPromptLayout {
  readonly scrollStart: number;
  readonly visibleCount: number;
  readonly cursorColumn: number;
}

/**
 * Draws a single-line text prompt with explicit grapheme cursor, horizontal viewport scrolling, validation error
 * display, and Decision 1 paste-suppressed status indicator.
 */
export function drawTextPrompt(grid: Grid, y: number, options: TextPromptOptions): TextPromptLayout {
  const startX = options.x ?? (grid.columns >= 4 ? 1 : 0);
  const availWidth = Math.min(
    options.width ?? Math.max(0, grid.columns - startX - (grid.columns >= 4 ? 1 : 0)),
    grid.columns - startX,
  );
  if (y < 0 || y >= grid.rows || availWidth <= 0) {
    return { scrollStart: 0, visibleCount: 0, cursorColumn: startX };
  }

  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const color = options.color !== false;
  grid.fillRect(startX, y, availWidth, 1, null, ' ', ascii);

  const labelText = `${sanitize(options.label, ascii)}: `;
  const labelWidth = Math.min(stringWidth(labelText), availWidth);
  const labelWritten = grid.putStyled(startX, y, labelText, theme.prompt.label, availWidth, ascii);

  const afterLabel = availWidth - labelWritten;
  if (afterLabel <= 0) {
    return { scrollStart: 0, visibleCount: 0, cursorColumn: startX + labelWidth };
  }

  // Decide right-side status indicator: pasteSuppressed > validation error > key hint.
  const pasteActive = options.pasteSuppressed === true;
  const hasError = !pasteActive && options.error !== null && options.error !== undefined && options.error !== '';
  const rightRaw = pasteActive
    ? (options.pasteSuppressedText ??
      (ascii ? 'Paste suppressed - wait or Ctrl-C' : 'Paste suppressed — wait or Ctrl-C'))
    : hasError
      ? options.error!
      : (options.hint ?? (ascii ? 'enter accept | esc cancel' : 'enter accept · esc cancel'));
  const rightClean = sanitize(rightRaw, ascii);
  const rightStyle = pasteActive ? theme.prompt.pasteSuppressed : hasError ? theme.prompt.error : theme.prompt.hint;
  const rightAsPill = pasteActive && rightStyle.bg !== undefined;
  const rightIdealWidth = rightAsPill
    ? stringWidth(ascii ? `[${rightClean}]` : ` ${rightClean} `)
    : stringWidth(rightClean);

  const minField = Math.min(10, Math.max(3, afterLabel));
  const maxRightBudget = Math.max(0, afterLabel - minField - 2);
  const rightWidth = rightIdealWidth > 0 && maxRightBudget >= 4 ? Math.min(rightIdealWidth, maxRightBudget) : 0;
  const fieldWidth = rightWidth > 0 ? afterLabel - rightWidth - 2 : afterLabel;
  const fieldX = startX + labelWritten;

  if (rightWidth > 0) {
    const rightX = startX + availWidth - rightWidth;
    if (rightAsPill) grid.drawPill(rightX, y, rightClean, rightStyle, ascii, rightWidth);
    else grid.putStyled(rightX, y, rightClean, rightStyle, rightWidth, ascii);
  }

  // Prepare grapheme clusters and widths, preserving cursor index alignment with `options.value`.
  const rawClusters = graphemes(options.value);
  const clusters = rawClusters.map((cluster) => sanitize(cluster, ascii));
  const widths: number[] = clusters.map((cluster) => clusterWidth(cluster));
  const cursor = Math.max(0, Math.min(Math.trunc(options.cursor), clusters.length));
  const atEnd = cursor === clusters.length;
  const inlineCaret = !color && !atEnd ? (ascii ? '|' : '▏') : '';
  const endCaret = ascii ? '_' : '▌';
  const caretExtraWidth = inlineCaret !== '' ? 1 : 0;
  const endExtraWidth = atEnd ? 1 : 0;
  const ellipsis = ascii ? '~' : '…';

  const totalContentWidth = widths.reduce((sum, w) => sum + w, 0) + caretExtraWidth + endExtraWidth;
  let scrollStart = 0;

  if (totalContentWidth > fieldWidth) {
    // Check whether cursor fits without scrolling left.
    let widthBeforeCursor = 0;
    for (let i = 0; i < cursor; i += 1) widthBeforeCursor += widths[i]!;
    const cursorGlyphWidth = atEnd ? 1 : (widths[cursor] ?? 1) + caretExtraWidth;
    const rightReserve = cursor < clusters.length - 1 ? 1 : 0; // space for trailing overflow mark if more follows
    if (widthBeforeCursor + cursorGlyphWidth + rightReserve <= fieldWidth) {
      scrollStart = 0;
    } else {
      // Reserve 1 column on the left for the leading overflow indicator and walk backward from cursor.
      const leftReserve = fieldWidth >= 3 ? 1 : 0;
      const budget = Math.max(1, fieldWidth - leftReserve - rightReserve - cursorGlyphWidth);
      let used = 0;
      scrollStart = cursor;
      for (let i = cursor - 1; i >= 0; i -= 1) {
        const w = widths[i]!;
        if (used + w > budget) break;
        used += w;
        scrollStart = i;
      }
    }
  }

  let x = fieldX;
  const fieldEnd = fieldX + fieldWidth;
  if (scrollStart > 0 && x < fieldEnd) {
    x += grid.putStyled(x, y, ellipsis, theme.muted, 1, ascii);
  }

  let visibleCount = 0;
  let cursorColumn = x;
  let truncatedRight = false;

  for (let i = scrollStart; i < clusters.length; i += 1) {
    const cluster = clusters[i]!;
    const w = widths[i]!;
    if (w === 0) continue;

    const isCursor = i === cursor;
    const hasMoreAfter = i < clusters.length - 1;
    const rightReserve = hasMoreAfter ? 1 : 0;
    const needed = w + (isCursor ? caretExtraWidth : 0);

    if (x + needed + rightReserve > fieldEnd) {
      if (isCursor && x + needed <= fieldEnd) {
        // Always prioritize drawing the cursor cell if it fits at the right edge.
      } else {
        truncatedRight = true;
        break;
      }
    }

    if (isCursor) {
      cursorColumn = x;
      if (inlineCaret !== '') {
        x += grid.putStyled(x, y, inlineCaret, theme.prompt.value, fieldEnd - x, ascii);
        x += grid.putStyled(x, y, cluster, theme.prompt.value, fieldEnd - x, ascii);
      } else {
        x += grid.putStyled(x, y, cluster, theme.prompt.cursor, fieldEnd - x, ascii);
      }
    } else {
      x += grid.putStyled(x, y, cluster, theme.prompt.value, fieldEnd - x, ascii);
    }
    visibleCount += 1;
  }

  if (atEnd && x < fieldEnd) {
    cursorColumn = x;
    grid.putStyled(x, y, endCaret, color ? theme.prompt.cursor : theme.prompt.value, 1, ascii);
  } else if (truncatedRight && x < fieldEnd) {
    grid.putStyled(x, y, ellipsis, theme.muted, 1, ascii);
  }

  return { scrollStart, visibleCount, cursorColumn };
}

export interface PaneRow {
  readonly text: string;
  readonly style?: CellStyle | null | undefined;
  readonly prefix?: string | undefined;
  readonly prefixStyle?: CellStyle | null | undefined;
  /** Highlights the full interior row width (e.g. for an active selected list item). */
  readonly fillStyle?: CellStyle | null | undefined;
}

export interface ScrollablePaneOptions {
  readonly title?: string | undefined;
  readonly rightTitle?: string | undefined;
  readonly focused?: boolean | undefined;
  readonly lines: readonly PaneRow[];
  readonly scrollOffset: number;
  readonly ascii?: boolean | undefined;
  readonly border?: BorderChars | undefined;
  readonly borderStyle?: CellStyle | null | undefined;
  readonly titleStyle?: CellStyle | null | undefined;
  readonly focusIndicator?: boolean | undefined;
  readonly emptyText?: string | undefined;
  readonly theme?: Theme | undefined;
}

export interface ScrollablePaneLayout {
  readonly clampedOffset: number;
  readonly maxOffset: number;
  readonly viewportHeight: number;
  readonly contentWidth: number;
  readonly overflowing: boolean;
}

/**
 * Draws a framed scrollable pane with color + non-color focus chrome, a cleanly clamped slice of `lines`,
 * and a proportional scrollbar whenever content overflows the interior viewport.
 */
export function drawScrollablePane(grid: Grid, rect: Rect, options: ScrollablePaneOptions): ScrollablePaneLayout {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const focused = options.focused === true;

  const viewportHeight = Math.max(0, Math.floor(rect.height) - 2);
  const innerWidth = Math.max(0, Math.floor(rect.width) - 2);
  const contentHeight = options.lines.length;
  const overflowing = viewportHeight > 0 && contentHeight > viewportHeight;
  const maxOffset = overflowing ? contentHeight - viewportHeight : 0;
  const clampedOffset = overflowing ? Math.max(0, Math.min(Math.trunc(options.scrollOffset), maxOffset)) : 0;

  grid.drawBox(rect, {
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(options.rightTitle !== undefined ? { rightTitle: options.rightTitle } : {}),
    focused,
    ascii,
    ...(options.border !== undefined ? { border: options.border } : {}),
    ...(options.borderStyle !== undefined ? { borderStyle: options.borderStyle } : {}),
    ...(options.titleStyle !== undefined ? { titleStyle: options.titleStyle } : {}),
    ...(options.focusIndicator !== undefined ? { focusIndicator: options.focusIndicator } : {}),
  });

  if (viewportHeight === 0 || innerWidth === 0) {
    return { clampedOffset, maxOffset, viewportHeight, contentWidth: 0, overflowing };
  }

  const innerLeft = Math.floor(rect.x) + 1;
  const innerTop = Math.floor(rect.y) + 1;
  const innerRight = innerLeft + innerWidth;
  const showScrollbar = overflowing && innerWidth >= 2;
  const scrollbarX = innerRight - 1;

  if (showScrollbar) {
    grid.drawScrollbar(scrollbarX, innerTop, viewportHeight, clampedOffset, contentHeight, viewportHeight, {
      focused,
      ascii,
      trackStyle: theme.scrollbar.track,
      thumbStyle: focused ? theme.scrollbar.thumbFocused : theme.scrollbar.thumb,
    });
  }

  const padLeft = innerWidth >= 4 ? 1 : 0;
  const contentX = innerLeft + padLeft;
  const contentRight = showScrollbar ? scrollbarX - (innerWidth >= 4 ? 1 : 0) : innerRight - padLeft;
  const contentWidth = Math.max(0, contentRight - contentX);
  const fillRight = showScrollbar ? scrollbarX : innerRight;

  if (contentWidth === 0) {
    return { clampedOffset, maxOffset, viewportHeight, contentWidth, overflowing };
  }

  if (options.lines.length === 0) {
    if (options.emptyText !== undefined && options.emptyText !== '') {
      grid.putStyled(
        contentX,
        innerTop,
        truncate(options.emptyText, contentWidth, ascii),
        theme.muted,
        contentWidth,
        ascii,
      );
    }
    return { clampedOffset, maxOffset, viewportHeight, contentWidth, overflowing };
  }

  const slice = options.lines.slice(clampedOffset, clampedOffset + viewportHeight);
  slice.forEach((line, index) => {
    const rowY = innerTop + index;
    const fillBg = line.fillStyle?.bg;
    if (line.fillStyle !== undefined && line.fillStyle !== null) {
      grid.fillRect(innerLeft, rowY, fillRight - innerLeft, 1, line.fillStyle, ' ', ascii);
    }

    const withBg = (style: CellStyle | null | undefined): CellStyle | null => {
      if (style === null || style === undefined) return fillBg !== undefined ? { bg: fillBg } : null;
      if (fillBg !== undefined && style.bg === undefined) return { ...style, bg: fillBg };
      return style;
    };

    let x = contentX;
    let remaining = contentWidth;
    if (line.prefix !== undefined && line.prefix !== '') {
      const used = grid.putStyled(x, rowY, line.prefix, withBg(line.prefixStyle ?? line.style), remaining, ascii);
      x += used + 1;
      remaining = Math.max(0, contentX + contentWidth - x);
    }
    if (remaining > 0) {
      grid.putStyled(x, rowY, line.text, withBg(line.style), remaining, ascii);
    }
  });

  return { clampedOffset, maxOffset, viewportHeight, contentWidth, overflowing };
}
