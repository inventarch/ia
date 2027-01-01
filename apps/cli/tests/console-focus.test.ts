/**
 * Scroll clamping, pane/overlay focus restoration, and grapheme-safe inline text editing (console/focus.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  applyTextEdit,
  backspace,
  clampScroll,
  createTextBuffer,
  cursorColumn,
  deleteForward,
  deleteToEnd,
  deleteToStart,
  deleteWordBack,
  FocusManager,
  insertText,
  maxScrollOffset,
  moveEnd,
  moveHome,
  moveLeft,
  moveRight,
  scrollBy,
  TextBuffer,
} from '../src/console/focus.js';
import { KeyDecoder } from '../src/console/keys.js';

describe('clampScroll and scrollBy', () => {
  it('overflowing pane: pressing Down repeatedly at bottom stays at maxOffset and a single Up yields maxOffset - 1', () => {
    const contentHeight = 30;
    const viewportHeight = 10;
    const maxOffset = maxScrollOffset(contentHeight, viewportHeight);
    expect(maxOffset).toBe(20);

    let offset = 18;
    offset = scrollBy(offset, 1, contentHeight, viewportHeight);
    expect(offset).toBe(19);
    offset = scrollBy(offset, 1, contentHeight, viewportHeight);
    expect(offset).toBe(20);
    // Repeated Down presses at the bottom never accumulate overshoot.
    for (let press = 0; press < 10; press += 1) {
      offset = scrollBy(offset, 1, contentHeight, viewportHeight);
      expect(offset).toBe(maxOffset);
    }
    // Single Up immediately moves up by 1.
    offset = scrollBy(offset, -1, contentHeight, viewportHeight);
    expect(offset).toBe(maxOffset - 1);
  });

  it('non-overflowing pane: stays at 0 regardless of Down or PageDown presses', () => {
    for (const [contentHeight, viewportHeight] of [
      [0, 10],
      [5, 10],
      [10, 10],
    ] as const) {
      expect(maxScrollOffset(contentHeight, viewportHeight)).toBe(0);
      expect(clampScroll(0, contentHeight, viewportHeight)).toBe(0);
      expect(clampScroll(7, contentHeight, viewportHeight)).toBe(0);
      expect(clampScroll(-3, contentHeight, viewportHeight)).toBe(0);

      let offset = 0;
      for (let press = 0; press < 5; press += 1) {
        offset = scrollBy(offset, 1, contentHeight, viewportHeight);
        expect(offset).toBe(0);
      }
      offset = scrollBy(offset, 10, contentHeight, viewportHeight);
      expect(offset).toBe(0);
      offset = scrollBy(offset, -1, contentHeight, viewportHeight);
      expect(offset).toBe(0);
    }
  });

  it('post-resize re-clamp: expanding and shrinking viewport clamps stored offsets cleanly', () => {
    const contentHeight = 30;
    // Scroll to bottom in a 10-line viewport.
    let offset = scrollBy(0, 100, contentHeight, 10);
    expect(offset).toBe(20);

    // Terminal grows so viewport is 20 lines (maxOffset = 10): clampScroll brings 20 -> 10.
    expect(clampScroll(offset, contentHeight, 20)).toBe(10);
    // Even if scrollBy receives the pre-resize offset directly, clamping first makes Up yield 9 immediately.
    expect(scrollBy(offset, -1, contentHeight, 20)).toBe(9);
    offset = clampScroll(offset, contentHeight, 20);
    expect(offset).toBe(10);

    // Terminal grows past contentHeight (viewport 35): becomes non-overflowing -> 0.
    offset = clampScroll(offset, contentHeight, 35);
    expect(offset).toBe(0);
    expect(scrollBy(offset, 1, contentHeight, 35)).toBe(0);

    // Terminal shrinks again (viewport 12, maxOffset = 18): scrolling resumes cleanly from 0.
    offset = scrollBy(offset, 1, contentHeight, 12);
    expect(offset).toBe(1);
    offset = scrollBy(offset, 50, contentHeight, 12);
    expect(offset).toBe(18);
    expect(scrollBy(offset, -1, contentHeight, 12)).toBe(17);
  });

  it('handles degenerate inputs without NaN or negative zero', () => {
    expect(Object.is(clampScroll(-0, 10, 5), 0)).toBe(true);
    expect(clampScroll(Number.NaN, 10, 5)).toBe(0);
    expect(clampScroll(5, 10, 0)).toBe(0);
    expect(clampScroll(5, -5, 10)).toBe(0);
    expect(scrollBy(5, Number.NaN, 20, 10)).toBe(5);
    expect(scrollBy(2, -10, 20, 10)).toBe(0);
  });
});

describe('FocusManager', () => {
  type Pane = 'list' | 'detail' | 'footer';
  type Overlay = 'help' | 'prompt' | 'confirm';

  it('tracks active pane and switches panes cleanly', () => {
    const fm = new FocusManager<Pane, Overlay>(['list', 'detail', 'footer']);
    expect(fm.panes).toEqual(['list', 'detail', 'footer']);
    expect(fm.pane).toBe('list');
    expect(fm.isFocused('list')).toBe(true);
    expect(fm.isFocused('detail')).toBe(false);
    expect(fm.overlay).toBeNull();
    expect(fm.hasOverlay).toBe(false);

    expect(fm.nextPane()).toBe('detail');
    expect(fm.isFocused('detail')).toBe(true);
    expect(fm.nextPane()).toBe('footer');
    expect(fm.nextPane()).toBe('list');
    expect(fm.prevPane()).toBe('footer');
    expect(fm.focus('detail')).toBe(true);
    expect(fm.pane).toBe('detail');
    expect(fm.focus('missing' as Pane)).toBe(false);
    expect(fm.pane).toBe('detail');
  });

  it('restores exact prior pane focus across nested overlay push/pop transitions', () => {
    const fm = new FocusManager<Pane, Overlay>(['list', 'detail'], 'detail');
    expect(fm.isFocused('detail')).toBe(true);

    fm.pushOverlay('help');
    expect(fm.hasOverlay).toBe(true);
    expect(fm.overlay).toBe('help');
    expect(fm.isOverlayActive('help')).toBe(true);
    expect(fm.isFocused('detail')).toBe(false);
    expect(fm.isFocused('list')).toBe(false);

    // Even if base pane changes while an overlay is open, popping restores the pane active when pushed.
    fm.focus('list');
    fm.pushOverlay('prompt');
    expect(fm.overlays).toEqual(['help', 'prompt']);
    expect(fm.overlay).toBe('prompt');

    expect(fm.popOverlay()).toBe('prompt');
    expect(fm.overlay).toBe('help');
    expect(fm.pane).toBe('list');
    expect(fm.isFocused('list')).toBe(false);

    expect(fm.popOverlay()).toBe('help');
    expect(fm.overlay).toBeNull();
    expect(fm.hasOverlay).toBe(false);
    expect(fm.pane).toBe('detail');
    expect(fm.isFocused('detail')).toBe(true);

    // Popping an empty stack is a safe no-op.
    expect(fm.popOverlay()).toBeNull();
    expect(fm.pane).toBe('detail');
  });

  it('clearOverlays unwinds all overlays and restores the original base pane', () => {
    const fm = new FocusManager<Pane, Overlay>(['list', 'detail'], 'detail');
    fm.pushOverlay('help');
    fm.focus('list');
    fm.pushOverlay('confirm');
    fm.clearOverlays();
    expect(fm.hasOverlay).toBe(false);
    expect(fm.pane).toBe('detail');
    expect(fm.isFocused('detail')).toBe(true);
  });

  it('setPanes keeps active pane when still present and falls back cleanly otherwise', () => {
    const fm = new FocusManager<Pane, Overlay>(['list', 'detail', 'footer'], 'footer');
    fm.pushOverlay('help');
    fm.setPanes(['list', 'detail'], 'detail');
    expect(fm.pane).toBe('detail');
    // Saved overlay pane ('footer') is no longer registered, so pop keeps valid active pane.
    expect(fm.popOverlay()).toBe('help');
    expect(fm.pane).toBe('detail');
    expect(fm.isFocused('detail')).toBe(true);

    expect(() => new FocusManager<Pane>([])).toThrow();
    expect(() => new FocusManager<Pane>(['list'], 'detail')).toThrow();
  });
});

describe('TextBuffer', () => {
  it('supports grapheme-safe cursor movement, insertion, backspace, and forward delete', () => {
    // Mix ASCII, CJK, combining mark (e + acute), flag (two regional indicators), and ZWJ family emoji.
    const initial = createTextBuffer('a用户e\u0301🇺🇸👨‍👩‍👧‍👦z');
    expect(initial.cursor).toBe(7);

    // Move left across 'z', then delete the ZWJ family emoji as a single cluster with backspace.
    let buf = moveLeft(initial);
    expect(buf.cursor).toBe(6);
    buf = backspace(buf);
    expect(buf).toEqual({ value: 'a用户e\u0301🇺🇸z', cursor: 5 });

    // Move left across flag, then forward-delete the flag as a single cluster.
    buf = moveLeft(buf);
    expect(buf.cursor).toBe(4);
    buf = deleteForward(buf);
    expect(buf).toEqual({ value: 'a用户e\u0301z', cursor: 4 });

    // Backspace deletes 'e\u0301' as one grapheme cluster without leaving a stray base 'e'.
    buf = backspace(buf);
    expect(buf).toEqual({ value: 'a用户z', cursor: 3 });

    // Insert rocket emoji in the middle and verify display cursor column width.
    buf = insertText(buf, '🚀');
    expect(buf).toEqual({ value: 'a用户🚀z', cursor: 4 });
    // Width before cursor: 'a'(1) + '用'(2) + '户'(2) + '🚀'(2) = 7 columns.
    expect(cursorColumn(buf)).toBe(7);

    // Home / End / boundary clamps.
    expect(moveLeft(moveHome(buf))).toEqual({ value: 'a用户🚀z', cursor: 0 });
    expect(backspace(moveHome(buf))).toEqual({ value: 'a用户🚀z', cursor: 0 });
    expect(moveRight(moveEnd(buf))).toEqual({ value: 'a用户🚀z', cursor: 5 });
    expect(deleteForward(moveEnd(buf))).toEqual({ value: 'a用户🚀z', cursor: 5 });

    // Original buffer was never mutated.
    expect(initial.value).toBe('a用户e\u0301🇺🇸👨‍👩‍👧‍👦z');
    expect(initial.cursor).toBe(7);
  });

  it('supports deleteToStart (ctrl-u), deleteToEnd (ctrl-k), and deleteWordBack (ctrl-w)', () => {
    const mid = createTextBuffer('alpha beta gamma', 10);
    expect(deleteToStart(mid)).toEqual({ value: ' gamma', cursor: 0 });
    expect(deleteToEnd(mid)).toEqual({ value: 'alpha beta', cursor: 10 });
    expect(deleteWordBack(mid)).toEqual({ value: 'alpha  gamma', cursor: 6 });

    // Trailing whitespace + word before cursor (including multi-byte/emoji word).
    expect(deleteWordBack(createTextBuffer('alpha 🚀beta   '))).toEqual({ value: 'alpha ', cursor: 6 });
    expect(deleteWordBack(createTextBuffer('   '))).toEqual({ value: '', cursor: 0 });
    expect(deleteWordBack(createTextBuffer('word', 0))).toEqual({ value: 'word', cursor: 0 });

    // Namespace helper mirrors standalone exports.
    let buf = TextBuffer.create('hello');
    buf = TextBuffer.moveHome(buf);
    buf = TextBuffer.insert(buf, 'say ');
    expect(buf).toEqual({ value: 'say hello', cursor: 4 });
  });

  it('integrates cleanly with KeyDecoder in text mode including shortcuts as text and editing keys', () => {
    const decoder = new KeyDecoder();
    decoder.mode = 'text';
    // Type shortcuts 'qjk?r', move home, insert 'x', move right, delete 'q', jump end, delete word back.
    const inputs = decoder.push('foo qjk?r\x1b[H\x1b[C\x1b[C\x1b[C\x1b[C\x1b[3~\x05\x17bar');
    let buf = createTextBuffer('');
    for (const entry of inputs) {
      const next = applyTextEdit(buf, entry);
      if (next !== null) buf = next;
    }
    expect(buf).toEqual({ value: 'foo bar', cursor: 7 });

    // Non-editing keys return null so caller handles submit/cancel/ignore.
    for (const nonEdit of decoder.push('\r\x1b[A\t\x03')) {
      expect(applyTextEdit(buf, nonEdit)).toBeNull();
    }
  });
});
