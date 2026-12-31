/**
 * Pure scroll clamping, pane/overlay focus management, and grapheme-safe inline text buffer helpers for the console
 * (Stage A / M1). All scroll helpers keep non-overflowing panes at `0` and clamp before and after stepping so pressing
 * Down at the bottom never accumulates invisible overshoot.
 */
import type { Input } from './keys.js';
import { graphemes, stringWidth } from './width.js';

/** Maximum valid vertical scroll offset for `contentHeight` lines inside a `viewportHeight`-line viewport. */
export function maxScrollOffset(contentHeight: number, viewportHeight: number): number {
  if (!Number.isFinite(contentHeight) || !Number.isFinite(viewportHeight)) return 0;
  const content = Math.max(0, Math.floor(contentHeight));
  const viewport = Math.max(0, Math.floor(viewportHeight));
  if (viewport <= 0 || content <= viewport) return 0;
  return content - viewport;
}

/**
 * Clamps a vertical scroll offset to `[0, contentHeight - viewportHeight]`. Always returns `0` when
 * `contentHeight <= viewportHeight` (a non-overflowing pane MUST stay at `0`) or when the viewport has no height.
 */
export function clampScroll(offset: number, contentHeight: number, viewportHeight: number): number {
  const max = maxScrollOffset(contentHeight, viewportHeight);
  if (max === 0 || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.min(max, Math.trunc(offset)));
}

/**
 * Clamps `offset` to the valid range first, applies `delta`, then clamps again. Pressing Down repeatedly at the bottom
 * stays at `maxOffset` so a single Up immediately yields `maxOffset - 1`, and a non-overflowing pane always stays `0`.
 */
export function scrollBy(offset: number, delta: number, contentHeight: number, viewportHeight: number): number {
  const current = clampScroll(offset, contentHeight, viewportHeight);
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  return clampScroll(current + step, contentHeight, viewportHeight);
}

interface OverlayFrame<P extends string, O extends string> {
  readonly id: O;
  readonly previousPane: P;
}

/**
 * Tracks the active base pane and a stack of overlays/modals. Pushing an overlay snapshots the active pane; popping
 * restores the exact prior pane when the overlay closes.
 */
export class FocusManager<P extends string = string, O extends string = string> {
  private paneList: readonly P[];
  private currentPane: P;
  private readonly overlayStack: OverlayFrame<P, O>[] = [];

  constructor(panes: readonly P[], initial?: P) {
    const unique = [...new Set(panes)];
    if (unique.length === 0) throw new Error('FocusManager requires at least one pane.');
    if (initial !== undefined && !unique.includes(initial))
      throw new Error(`Initial focus pane "${initial}" is not in panes.`);
    this.paneList = unique;
    this.currentPane = initial ?? unique[0]!;
  }

  /** Registered panes in focus-cycle order. */
  get panes(): readonly P[] {
    return this.paneList;
  }

  /** Active base pane (preserved beneath any open overlays). */
  get pane(): P {
    return this.currentPane;
  }

  /** Topmost open overlay id, or `null` when no overlay is open. */
  get overlay(): O | null {
    return this.overlayStack.length === 0 ? null : this.overlayStack[this.overlayStack.length - 1]!.id;
  }

  /** Open overlay ids from bottom to top. */
  get overlays(): readonly O[] {
    return this.overlayStack.map((frame) => frame.id);
  }

  /** True when at least one overlay/modal is open above the base panes. */
  get hasOverlay(): boolean {
    return this.overlayStack.length > 0;
  }

  /** True when `pane` currently holds active keyboard focus (no overlay is covering it). */
  isFocused(pane: P): boolean {
    return this.overlayStack.length === 0 && this.currentPane === pane;
  }

  /** True when `id` is the topmost active overlay. */
  isOverlayActive(id: O): boolean {
    return this.overlay === id;
  }

  /** Focuses `pane` when registered; returns `false` without changing focus if unknown. */
  focus(pane: P): boolean {
    if (!this.paneList.includes(pane)) return false;
    this.currentPane = pane;
    return true;
  }

  /** Cycles focus forward to the next registered pane and returns it. */
  nextPane(): P {
    const index = this.paneList.indexOf(this.currentPane);
    this.currentPane = this.paneList[(index + 1) % this.paneList.length]!;
    return this.currentPane;
  }

  /** Cycles focus backward to the previous registered pane and returns it. */
  prevPane(): P {
    const index = this.paneList.indexOf(this.currentPane);
    this.currentPane = this.paneList[(index - 1 + this.paneList.length) % this.paneList.length]!;
    return this.currentPane;
  }

  /** Replaces the registered panes, keeping the active pane if still present or falling back to `fallback ?? panes[0]`. */
  setPanes(panes: readonly P[], fallback?: P): void {
    const unique = [...new Set(panes)];
    if (unique.length === 0) throw new Error('FocusManager requires at least one pane.');
    if (fallback !== undefined && !unique.includes(fallback))
      throw new Error(`Fallback focus pane "${fallback}" is not in panes.`);
    this.paneList = unique;
    if (!unique.includes(this.currentPane)) this.currentPane = fallback ?? unique[0]!;
  }

  /** Pushes an overlay onto the stack, remembering the current base pane to restore on pop. */
  pushOverlay(id: O): void {
    this.overlayStack.push({ id, previousPane: this.currentPane });
  }

  /** Pops the topmost overlay, restoring the exact pane focused when it opened; returns its id or `null` if empty. */
  popOverlay(): O | null {
    const frame = this.overlayStack.pop();
    if (frame === undefined) return null;
    if (this.paneList.includes(frame.previousPane)) this.currentPane = frame.previousPane;
    return frame.id;
  }

  /** Closes every open overlay and restores the pane focused before the bottom-most overlay opened. */
  clearOverlays(): void {
    while (this.overlayStack.length > 0) this.popOverlay();
  }
}

/** Immutable single-line text buffer whose `cursor` is a grapheme cluster index in `[0, graphemes(value).length]`. */
export interface TextBuffer {
  readonly value: string;
  readonly cursor: number;
}

const clampCursor = (cursor: number, length: number): number =>
  !Number.isFinite(cursor) ? length : Math.max(0, Math.min(length, Math.trunc(cursor)));

const isSpaceCluster = (cluster: string): boolean => /^\s+$/u.test(cluster);

/** Creates a `TextBuffer` with `cursor` clamped to grapheme bounds (defaults to end of `value`). */
export function createTextBuffer(value = '', cursor?: number): TextBuffer {
  const clusters = graphemes(value);
  return { value, cursor: cursor === undefined ? clusters.length : clampCursor(cursor, clusters.length) };
}

/** Inserts `text` at `buffer.cursor`, advancing the cursor past the inserted grapheme clusters. */
export function insertText(buffer: TextBuffer, text: string): TextBuffer {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  if (text === '') return pos === buffer.cursor ? buffer : { value: buffer.value, cursor: pos };
  const before = clusters.slice(0, pos).join('');
  const after = clusters.slice(pos).join('');
  const value = before + text + after;
  const nextClusters = graphemes(value);
  const cursor = Math.min(graphemes(before + text).length, nextClusters.length);
  return { value, cursor };
}

/** Moves the cursor left by one grapheme cluster. */
export function moveLeft(buffer: TextBuffer): TextBuffer {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  return { value: buffer.value, cursor: Math.max(0, pos - 1) };
}

/** Moves the cursor right by one grapheme cluster. */
export function moveRight(buffer: TextBuffer): TextBuffer {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  return { value: buffer.value, cursor: Math.min(clusters.length, pos + 1) };
}

/** Moves the cursor to the start of the buffer (`0`). */
export function moveHome(buffer: TextBuffer): TextBuffer {
  return { value: buffer.value, cursor: 0 };
}

/** Moves the cursor to the end of the buffer (`graphemes(value).length`). */
export function moveEnd(buffer: TextBuffer): TextBuffer {
  return { value: buffer.value, cursor: graphemes(buffer.value).length };
}

/** Removes the grapheme cluster immediately before the cursor. */
export function backspace(buffer: TextBuffer): TextBuffer {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  if (pos === 0) return { value: buffer.value, cursor: 0 };
  const value = [...clusters.slice(0, pos - 1), ...clusters.slice(pos)].join('');
  return { value, cursor: Math.min(pos - 1, graphemes(value).length) };
}

/** Removes the grapheme cluster at the cursor (forward Delete). */
export function deleteForward(buffer: TextBuffer): TextBuffer {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  if (pos >= clusters.length) return { value: buffer.value, cursor: clusters.length };
  const value = [...clusters.slice(0, pos), ...clusters.slice(pos + 1)].join('');
  return { value, cursor: Math.min(pos, graphemes(value).length) };
}

/** Removes all grapheme clusters before the cursor (`Ctrl-U`). */
export function deleteToStart(buffer: TextBuffer): TextBuffer {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  if (pos === 0) return { value: buffer.value, cursor: 0 };
  return { value: clusters.slice(pos).join(''), cursor: 0 };
}

/** Removes all grapheme clusters from the cursor to the end of the buffer (`Ctrl-K`). */
export function deleteToEnd(buffer: TextBuffer): TextBuffer {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  if (pos >= clusters.length) return { value: buffer.value, cursor: clusters.length };
  return { value: clusters.slice(0, pos).join(''), cursor: pos };
}

/** Removes trailing whitespace before the cursor followed by the preceding whitespace-delimited word (`Ctrl-W`). */
export function deleteWordBack(buffer: TextBuffer): TextBuffer {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  if (pos === 0) return { value: buffer.value, cursor: 0 };
  let target = pos;
  while (target > 0 && isSpaceCluster(clusters[target - 1]!)) target -= 1;
  while (target > 0 && !isSpaceCluster(clusters[target - 1]!)) target -= 1;
  const value = [...clusters.slice(0, target), ...clusters.slice(pos)].join('');
  return { value, cursor: Math.min(target, graphemes(value).length) };
}

/** Display column width of the text before the cursor (using `stringWidth` from `width.ts`). */
export function cursorColumn(buffer: TextBuffer): number {
  const clusters = graphemes(buffer.value);
  const pos = clampCursor(buffer.cursor, clusters.length);
  return stringWidth(clusters.slice(0, pos).join(''));
}

/**
 * Applies a decoded text-mode `Input` event to `buffer`, returning the updated `TextBuffer` or `null` when the input
 * is not an in-buffer edit (e.g. `enter`, `escape`, `interrupt`, `tab`, `other`).
 */
export function applyTextEdit(buffer: TextBuffer, input: Input): TextBuffer | null {
  if (input.kind === 'text') return insertText(buffer, input.text);
  switch (input.key) {
    case 'left':
      return moveLeft(buffer);
    case 'right':
      return moveRight(buffer);
    case 'home':
    case 'ctrl-a':
      return moveHome(buffer);
    case 'end':
    case 'ctrl-e':
      return moveEnd(buffer);
    case 'backspace':
      return backspace(buffer);
    case 'delete':
      return deleteForward(buffer);
    case 'ctrl-u':
      return deleteToStart(buffer);
    case 'ctrl-k':
      return deleteToEnd(buffer);
    case 'ctrl-w':
      return deleteWordBack(buffer);
    default:
      return null;
  }
}

/** Grouped pure helpers for `TextBuffer` alongside the standalone named exports. */
export const TextBuffer = {
  create: createTextBuffer,
  insert: insertText,
  moveLeft,
  moveRight,
  moveHome,
  moveEnd,
  backspace,
  deleteForward,
  deleteToStart,
  deleteToEnd,
  deleteWordBack,
  cursorColumn,
  applyEdit: applyTextEdit,
} as const;
