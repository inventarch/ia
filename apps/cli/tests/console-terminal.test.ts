/**
 * The console's cell grid, theme, screen, frame scheduler and composable widgets (console/theme.ts, console/grid.ts,
 * console/terminal.ts, console/widgets.ts): a frame is written as the rows that changed, in one write wrapped in
 * synchronized-output markers; a resize repaints everything; leaving restores raw mode, the cursor and the main
 * screen, also when a frame throws; and no escape sequence from data ever reaches the terminal.
 */
import { describe, expect, it } from 'vitest';
import { Grid } from '../src/console/grid.js';
import type { TerminalIO } from '../src/console/terminal.js';
import { createFrameScheduler, Screen } from '../src/console/terminal.js';
import {
  BORDERS,
  detectColorTier,
  FOCUS_CHROME,
  focusChromeFor,
  PALETTE,
  rgbTo256,
  rgbToAnsi16,
  sgrFor,
  SPINNER_FRAMES,
  spinnerFrame,
  THEME,
} from '../src/console/theme.js';
import {
  drawHeaderBar,
  drawKeyBar,
  drawScrollablePane,
  drawStatusBadge,
  drawTextPrompt,
} from '../src/console/widgets.js';

const ESC = '\x1b';
const OFF = { paste: `${ESC}[?2004l`, mouse: `${ESC}[?1000l${ESC}[?1002l${ESC}[?1003l${ESC}[?1006l` };
class Recorder implements TerminalIO {
  writes: string[] = [];
  synced: string[] = [];
  raw: boolean[] = [];
  /** A write whose data contains this throws, as a closed or failing terminal does. */
  failOn: string | null = null;
  failRaw = false;
  size = { columns: 20, rows: 4 };
  listeners: (() => void)[] = [];
  write(data: string): void {
    if (this.failOn !== null && data.includes(this.failOn)) throw new Error('write failed');
    this.writes.push(data);
  }
  writeSync(data: string): void {
    this.synced.push(data);
  }
  columns(): number {
    return this.size.columns;
  }
  rows(): number {
    return this.size.rows;
  }
  setRawMode(on: boolean): void {
    if (on && this.failRaw) throw new Error('raw mode refused');
    this.raw.push(on);
  }
  onResize(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }
  resize(columns: number, rows: number): void {
    this.size = { columns, rows };
    for (const listener of this.listeners) listener();
  }
}
const grid = (lines: readonly string[], columns = 20): Grid => {
  const out = new Grid(columns, lines.length);
  lines.forEach((line, y) => out.put(0, y, line));
  return out;
};
/** The rows a write moved to, by 1-based row number. */
const rowsWritten = (data: string): number[] => [...data.matchAll(/\x1b\[(\d+);1H/g)].map((match) => Number(match[1]));

describe('screen', () => {
  it('enter writes alt screen, hides the cursor, raw on', () => {
    const io = new Recorder();
    const screen = new Screen(io, false);
    screen.enter();
    expect(io.writes.join('')).toBe(`${ESC}[?1049h${ESC}[?25l${ESC}[?2004h`);
    expect(io.raw).toEqual([true]);
    expect(screen.active).toBe(true);
  });
  it('the second identical frame writes nothing', () => {
    const io = new Recorder();
    const screen = new Screen(io, false);
    screen.enter();
    screen.frame(grid(['one', 'two', 'three', 'four']));
    const count = io.writes.length;
    screen.frame(grid(['one', 'two', 'three', 'four']));
    expect(io.writes.length).toBe(count);
  });
  it('one changed row writes one row inside sync markers', () => {
    const io = new Recorder();
    const screen = new Screen(io, false);
    screen.enter();
    screen.frame(grid(['one', 'two', 'three', 'four']));
    io.writes = [];
    screen.frame(grid(['one', 'TWO', 'three', 'four']));
    expect(io.writes).toHaveLength(1);
    const data = io.writes[0]!;
    expect(data.startsWith(`${ESC}[?2026h`)).toBe(true);
    expect(data.endsWith(`${ESC}[?2026l`)).toBe(true);
    expect(rowsWritten(data)).toEqual([2]);
    expect(data).toBe(`${ESC}[?2026h${ESC}[2;1H${ESC}[2KTWO${ESC}[?2026l`);
  });
  it('resize repaints fully', () => {
    const io = new Recorder();
    const screen = new Screen(io, false);
    screen.enter();
    screen.frame(grid(['one', 'two', 'three', 'four']));
    io.writes = [];
    io.resize(30, 4);
    screen.frame(grid(['one', 'two', 'three', 'four'], 30));
    expect(io.writes).toHaveLength(1);
    expect(io.writes[0]).toContain(`${ESC}[2J`);
    expect(rowsWritten(io.writes[0]!)).toEqual([1, 2, 3, 4]);
    // invalidate() alone forces the same full repaint.
    io.writes = [];
    screen.invalidate();
    screen.frame(grid(['one', 'two', 'three', 'four'], 30));
    expect(rowsWritten(io.writes[0]!)).toEqual([1, 2, 3, 4]);
  });
  it('leave restores and is idempotent', () => {
    const io = new Recorder();
    const screen = new Screen(io, false);
    screen.enter();
    io.writes = [];
    screen.leave();
    screen.leave();
    expect(io.writes.join('')).toBe(`${OFF.paste}${OFF.mouse}${ESC}[?25h${ESC}[?1049l`);
    expect(io.raw).toEqual([true, false]);
    expect(screen.active).toBe(false);
    expect(io.listeners).toHaveLength(0);
  });
  it('a failure part-way through enter rolls back exactly what was acquired', () => {
    const refused = new Recorder();
    refused.failRaw = true;
    const screen = new Screen(refused, false);
    expect(() => screen.enter()).toThrow('raw mode refused');
    // Alternate screen, cursor and paste were taken, so all three are given back; raw mode never was, so it is left.
    expect(refused.writes.join('')).toBe(
      `${ESC}[?1049h${ESC}[?25l${ESC}[?2004h${OFF.paste}${OFF.mouse}${ESC}[?25h${ESC}[?1049l`,
    );
    expect(refused.raw).toEqual([]);
    expect(screen.active).toBe(false);
    expect(refused.listeners).toHaveLength(0);
    const halfway = new Recorder();
    halfway.failOn = '?2004h';
    const second = new Screen(halfway, false);
    expect(() => second.enter()).toThrow('write failed');
    expect(halfway.writes.join('')).toBe(`${ESC}[?1049h${ESC}[?25l${OFF.mouse}${ESC}[?25h${ESC}[?1049l`);
    expect(second.active).toBe(false);
    // Nothing is left held: a second leave writes nothing.
    halfway.writes = [];
    second.leave();
    expect(halfway.writes).toEqual([]);
  });
  it('leave keeps going when a piece fails, and a synchronous leave writes synchronously', () => {
    const io = new Recorder();
    const screen = new Screen(io, false);
    screen.enter();
    io.failOn = '?1049l';
    expect(() => screen.leave()).not.toThrow();
    expect(io.raw).toEqual([true, false]);
    expect(screen.active).toBe(false);
    const sync = new Recorder();
    const exiting = new Screen(sync, false);
    exiting.enter();
    sync.writes = [];
    exiting.leave(true);
    expect(sync.writes).toEqual([]);
    expect(sync.synced.join('')).toBe(`${OFF.paste}${OFF.mouse}${ESC}[?25h${ESC}[?1049l`);
  });
  it('raw mode taken outside the alternate screen is given back by leave', () => {
    const io = new Recorder();
    const screen = new Screen(io, false);
    screen.raw(true);
    expect(screen.active).toBe(false);
    screen.leave();
    expect(io.raw).toEqual([true, false]);
    expect(io.writes).toEqual([]);
  });
  it('restores on a throw during a frame', () => {
    const io = new Recorder();
    const screen = new Screen(io, false);
    screen.enter();
    const broken = grid(['one', 'two', 'three', 'four']);
    broken.row = () => {
      throw new Error('mid-frame');
    };
    expect(() => screen.frame(broken)).toThrow('mid-frame');
    expect(screen.active).toBe(false);
    expect(io.raw).toEqual([true, false]);
    expect(io.writes.join('')).toContain(`${ESC}[?25h${ESC}[?1049l`);
  });
  it('forwards optional colorTier to grid.row and defaults safely', () => {
    const io = new Recorder();
    const truecolor = new Screen(io, true, 'truecolor');
    expect(truecolor.tier).toBe('truecolor');
    truecolor.enter();
    const cells = new Grid(12, 1);
    cells.putStyled(0, 0, 'jade', { fg: PALETTE.jade, bold: true });
    io.writes = [];
    truecolor.frame(cells);
    expect(io.writes.join('')).toContain(`${ESC}[1;38;2;91;181;152mjade${ESC}[0m`);

    const defaultColor = new Screen(io, true);
    expect(defaultColor.tier).toBe('16');
    const noColor = new Screen(io, false, 'truecolor');
    expect(noColor.tier).toBe('none');
    io.writes = [];
    noColor.enter();
    io.writes = [];
    noColor.frame(cells);
    expect(io.writes.join('')).toContain(`${ESC}[2Kjade${ESC}[?2026l`);
  });
});

describe('grid', () => {
  it('a wide char at the last column is not split', () => {
    const cells = new Grid(5, 1);
    // The wide character would end past the edge, so the text is cut before it, never through it.
    expect(cells.put(0, 0, 'abcd用')).toBe(5);
    expect(cells.lines()).toEqual(['abcd…']);
    const last = new Grid(5, 1);
    expect(last.put(4, 0, '用')).toBe(1);
    expect(last.lines()).toEqual(['    …']);
    const fits = new Grid(6, 1);
    fits.put(0, 0, 'abcd用');
    expect(fits.lines()).toEqual(['abcd用']);
    // Overwriting half of a wide cell blanks its other half.
    fits.put(5, 0, 'x');
    expect(fits.lines()).toEqual(['abcd x']);
  });
  it('truncates at maxWidth with an ellipsis and never wraps', () => {
    const cells = new Grid(20, 1);
    cells.put(2, 0, 'ab🚀cd', null, 4);
    expect(cells.lines()).toEqual(['  ab…']);
    cells.put(0, 0, 'z'.repeat(30));
    expect(cells.lines()).toEqual(['z'.repeat(19) + '…']);
    const ascii = new Grid(6, 1);
    ascii.put(0, 0, 'abcdefgh', null, undefined, true);
    expect(ascii.lines()).toEqual(['abcde~']);
  });
  it('an escape sequence in data is never written', () => {
    const io = new Recorder();
    const screen = new Screen(io, true);
    screen.enter();
    const cells = new Grid(20, 2);
    cells.put(0, 0, `${ESC}[2Jboom\x07\x9b`, 'red');
    cells.put(0, 1, 'tab\there');
    io.writes = [];
    screen.frame(cells);
    const data = io.writes.join('');
    // Strip the screen's own sequences: cursor moves, row clears, SGR and the sync markers.
    const rest = data.replace(/\x1b\[(?:\?2026[hl]|2J|\d+;1H|2K|[0-9;]*m)/g, '');
    expect(rest).not.toContain(ESC);
    expect(rest).not.toContain('\x9b');
    expect(cells.lines()).toEqual(['\uFFFD[2Jboom\uFFFD\uFFFD', 'tab here']);
    const ascii = new Grid(10, 1);
    ascii.put(0, 0, `${ESC}x`, null, undefined, true);
    expect(ascii.lines()).toEqual(['?x']);
  });
  it('rows carry their role only when colour is on', () => {
    const cells = new Grid(10, 1);
    cells.put(0, 0, 'ok', 'green');
    cells.put(3, 0, 'no');
    expect(cells.row(0, false)).toBe('ok no');
    expect(cells.row(0, true)).toBe(`${ESC}[32mok${ESC}[0m no`);
  });
  it('putStyled renders across truecolor, 256, 16 and none tiers and sanitizes control chars', () => {
    const cells = new Grid(24, 2);
    cells.putStyled(0, 0, 'ia', { fg: PALETTE.jade, bg: PALETTE.deepJade, bold: true });
    cells.putStyled(0, 1, `${ESC}[31mhi\x07\x9b\tok`, { fg: PALETTE.teal, underline: true });

    expect(cells.row(0, false)).toBe('ia');
    expect(cells.row(0, true, 'none')).toBe('ia');
    expect(cells.row(0, true, 'truecolor')).toBe(`${ESC}[1;38;2;91;181;152;48;2;8;109;89mia${ESC}[0m`);
    expect(cells.row(0, true, '256')).toBe(
      `${ESC}[1;38;5;${rgbTo256(91, 181, 152)};48;5;${rgbTo256(8, 109, 89)}mia${ESC}[0m`,
    );
    expect(cells.row(0, true, '16')).toBe(
      `${ESC}[1;${rgbToAnsi16(91, 181, 152, false)};${rgbToAnsi16(8, 109, 89, true)}mia${ESC}[0m`,
    );

    // Control characters injected into styled cells are replaced before hitting SGR output.
    const styledRow = cells.row(1, true, 'truecolor');
    const stripped = styledRow.replace(/\x1b\[[0-9;]*m/g, '');
    expect(stripped).not.toContain(ESC);
    expect(stripped).not.toContain('\x07');
    expect(stripped).not.toContain('\x9b');
    expect(cells.lines()[1]).toBe('\uFFFD[31mhi\uFFFD\uFFFD ok');

    // ASCII mode uses `?` for control characters in styled cells too.
    const asciiCells = new Grid(12, 1);
    asciiCells.putStyled(0, 0, `${ESC}x\x07`, { fg: PALETTE.fail }, undefined, true);
    expect(asciiCells.lines()).toEqual(['?x?']);
  });
  it('fillRect fills bounded cells, preserves styled trailing spaces in color, and sanitizes fill char', () => {
    const cells = new Grid(8, 3);
    cells.fillRect(1, 0, 4, 2, { bg: PALETTE.selectionBg });
    expect(cells.row(0, true, 'truecolor')).toBe(` ${ESC}[48;2;19;50;44m    ${ESC}[0m`);
    expect(cells.row(1, true, 'truecolor')).toBe(` ${ESC}[48;2;19;50;44m    ${ESC}[0m`);
    expect(cells.row(2, true, 'truecolor')).toBe('');
    // In non-color mode trailing empty background spaces are trimmed cleanly.
    expect(cells.row(0, false)).toBe('');

    // Sanitizes control characters passed as fill char.
    const injected = new Grid(4, 1);
    injected.fillRect(0, 0, 3, 1, { fg: PALETTE.warn }, `${ESC}`, true);
    expect(injected.lines()).toEqual(['???']);
    const stripped = injected.row(0, true, 'truecolor').replace(/\x1b\[[0-9;]*m/g, '');
    expect(stripped).toBe('???');
  });
  it('drawBox distinguishes focused vs unfocused in color, NO_COLOR and ASCII', () => {
    const unfocused = new Grid(34, 4);
    unfocused.drawBox({ x: 0, y: 0, width: 34, height: 4 }, { title: 'Diagnostics', focused: false });
    const focused = new Grid(34, 4);
    focused.drawBox({ x: 0, y: 0, width: 34, height: 4 }, { title: 'Diagnostics', focused: true });

    // Unfocused uses rounded Unicode chrome; focused uses heavy chrome + filled marker + [ACTIVE].
    expect(unfocused.lines()[0]).toMatch(/^╭─ Diagnostics ─+╮$/);
    expect(unfocused.lines()[1]).toBe('│                                │');
    expect(unfocused.lines()[3]).toMatch(/^╰─+╯$/);

    expect(focused.lines()[0]).toContain('┏');
    expect(focused.lines()[0]).toContain('◆ Diagnostics');
    expect(focused.lines()[0]).toContain('[ACTIVE]');
    expect(focused.lines()[0]).toContain('┓');
    expect(focused.lines()[1]).toBe('┃                                ┃');
    expect(focused.lines()[3]).toMatch(/^┗━+┛$/);

    // Distinct in NO_COLOR plain lines AND distinct SGR in color mode.
    expect(focused.lines()).not.toEqual(unfocused.lines());
    expect(focused.row(0, true, 'truecolor')).toContain(sgrFor(THEME.borderFocused, 'truecolor'));
    expect(unfocused.row(0, true, 'truecolor')).toContain(sgrFor(THEME.border, 'truecolor'));

    // ASCII mode: pure printable ASCII, still unmistakably distinct between focused and unfocused.
    const asciiUnfocused = new Grid(34, 3);
    asciiUnfocused.drawBox({ x: 0, y: 0, width: 34, height: 3 }, { title: 'Diagnostics', focused: false, ascii: true });
    const asciiFocused = new Grid(34, 3);
    asciiFocused.drawBox({ x: 0, y: 0, width: 34, height: 3 }, { title: 'Diagnostics', focused: true, ascii: true });

    expect(asciiUnfocused.lines()[0]).toMatch(/^\+- Diagnostics -+\+$/);
    expect(asciiFocused.lines()[0]).toContain('* Diagnostics');
    expect(asciiFocused.lines()[0]).toContain('[ACTIVE]');
    expect(asciiFocused.lines()[0]).toContain('=');
    for (const line of [...asciiUnfocused.lines(), ...asciiFocused.lines()]) {
      expect(line).toMatch(/^[\x20-\x7e]*$/);
    }
    expect(asciiFocused.lines()).not.toEqual(asciiUnfocused.lines());

    // Control characters in box title are sanitized.
    const injectedTitle = new Grid(24, 3);
    injectedTitle.drawBox({ x: 0, y: 0, width: 24, height: 3 }, { title: `${ESC}[31mBad`, focused: false });
    expect(injectedTitle.lines()[0]).toContain('\uFFFD[31mBad');
    expect(injectedTitle.row(0, false)).not.toContain(ESC);
  });
  it('drawScrollbar hides when non-overflowing and positions thumb accurately from top to bottom', () => {
    const fits = new Grid(3, 6);
    expect(fits.drawScrollbar(1, 0, 6, 0, 4, 6)).toBe(false);
    expect(fits.lines()).toEqual(['', '', '', '', '', '']);

    // Overflowing at top (offset = 0)
    const top = new Grid(3, 6);
    expect(top.drawScrollbar(1, 0, 6, 0, 18, 6, { focused: true })).toBe(true);
    expect(top.lines()).toEqual([' █', ' █', ' │', ' │', ' │', ' │']);

    // Overflowing at bottom (offset = maxOffset = 12)
    const bottom = new Grid(3, 6);
    expect(bottom.drawScrollbar(1, 0, 6, 12, 18, 6, { focused: true })).toBe(true);
    expect(bottom.lines()).toEqual([' │', ' │', ' │', ' │', ' █', ' █']);

    // Unfocused vs focused and ASCII fallback
    const unfocused = new Grid(3, 6);
    unfocused.drawScrollbar(1, 0, 6, 0, 18, 6, { focused: false });
    expect(unfocused.lines()[0]).toBe(' ┃');

    const ascii = new Grid(3, 6);
    ascii.drawScrollbar(1, 0, 6, 6, 18, 6, { focused: true, ascii: true });
    expect(ascii.lines()).toEqual([' |', ' |', ' #', ' #', ' |', ' |']);
  });
  it('drawPill renders padded Unicode and bracketed ASCII pills and sanitizes content', () => {
    const cells = new Grid(20, 2);
    expect(cells.drawPill(0, 0, 'OK', THEME.badge.ok, false)).toBe(4);
    expect(cells.drawPill(0, 1, `OK${ESC}`, THEME.badge.ok, true)).toBe(5);
    expect(cells.lines()).toEqual([' OK', '[OK?]']);
    expect(cells.row(0, true, 'truecolor')).toContain(sgrFor(THEME.badge.ok, 'truecolor'));
  });
});

describe('theme', () => {
  it('detectColorTier resolves none, truecolor, 256 and 16 deterministically', () => {
    expect(detectColorTier({ COLORTERM: 'truecolor' }, false)).toBe('none');
    expect(detectColorTier({ COLORTERM: 'truecolor', NO_COLOR: '' }, true)).toBe('none');
    expect(detectColorTier({ COLORTERM: 'truecolor', NO_COLOR: '1' }, true)).toBe('none');
    expect(detectColorTier({ COLORTERM: 'truecolor' }, true)).toBe('truecolor');
    expect(detectColorTier({ COLORTERM: '24bit' }, true)).toBe('truecolor');
    expect(detectColorTier({ WT_SESSION: '00000000-0000-0000-0000-000000000000' }, true)).toBe('truecolor');
    expect(detectColorTier({ TERM: 'xterm-256color' }, true)).toBe('256');
    expect(detectColorTier({ TERM: 'screen-256color' }, true)).toBe('256');
    expect(detectColorTier({ TERM: 'xterm' }, true)).toBe('16');
    expect(detectColorTier({}, true)).toBe('16');
  });
  it('sgrFor encodes truecolor, 256, 16 and none exact sequences', () => {
    const sample = { fg: '#5bb598', bg: '#086d59', bold: true, italic: true, underline: true };
    expect(sgrFor(sample, 'none')).toBe('');
    expect(sgrFor({}, 'truecolor')).toBe('');
    expect(sgrFor(null, 'truecolor')).toBe('');
    expect(sgrFor(sample, 'truecolor')).toBe(`${ESC}[1;3;4;38;2;91;181;152;48;2;8;109;89m`);
    expect(sgrFor(sample, '256')).toBe(`${ESC}[1;3;4;38;5;72;48;5;23m`);
    expect(sgrFor(sample, '16')).toBe(`${ESC}[1;3;4;92;42m`);
    expect(sgrFor({ dim: true, inverse: true, fg: '#2dd4bf' }, 'truecolor')).toBe(`${ESC}[2;7;38;2;45;212;191m`);
    expect(sgrFor({ fg: '#fff' }, 'truecolor')).toBe(`${ESC}[38;2;255;255;255m`);
    // Invalid color strings are ignored safely rather than emitting broken escapes.
    expect(sgrFor({ fg: 'not-a-color' }, 'truecolor')).toBe('');
  });
  it('preserves InventArch palette, transparent canvas, focus chrome and spinner frames', () => {
    expect(PALETTE.jade).toBe('#5bb598');
    expect(PALETTE.teal).toBe('#2dd4bf');
    expect(PALETTE.deepJade).toBe('#086d59');
    expect(PALETTE.canvasBg).toBeUndefined();
    expect(THEME.text.bg).toBeUndefined();

    expect(focusChromeFor(true, false).border).toEqual(BORDERS.heavy);
    expect(focusChromeFor(false, false).border).toEqual(BORDERS.rounded);
    expect(FOCUS_CHROME.unicode.focused.tag).toBe('[ACTIVE]');
    expect(FOCUS_CHROME.ascii.focused.tag).toBe('[ACTIVE]');
    expect(FOCUS_CHROME.unicode.focused.marker).not.toBe(FOCUS_CHROME.unicode.unfocused.marker);
    expect(FOCUS_CHROME.ascii.focused.marker).not.toBe(FOCUS_CHROME.ascii.unfocused.marker);

    expect(SPINNER_FRAMES.unicode.length).toBeGreaterThanOrEqual(8);
    expect(SPINNER_FRAMES.ascii.every((frame) => /^[\x20-\x7e]$/.test(frame))).toBe(true);
    expect(spinnerFrame(0, false)).toBe(SPINNER_FRAMES.unicode[0]);
    expect(spinnerFrame(-1, true)).toBe(SPINNER_FRAMES.ascii[SPINNER_FRAMES.ascii.length - 1]);
  });
});

describe('frame scheduler', () => {
  it('coalesces rapid redraw bursts into one render per interval and supports flush and cancel', () => {
    interface FakeTimer {
      readonly id: number;
      readonly ms: number;
      readonly fn: () => void;
      cancelled: boolean;
    }
    let nextId = 1;
    const timers: FakeTimer[] = [];
    const setTimer = (fn: () => void, ms: number): number => {
      const id = nextId++;
      timers.push({ id, ms, fn, cancelled: false });
      return id;
    };
    const clearTimer = (id: number): void => {
      const found = timers.find((entry) => entry.id === id);
      if (found !== undefined) found.cancelled = true;
    };

    let renders = 0;
    const scheduler = createFrameScheduler(
      () => {
        renders += 1;
      },
      setTimer,
      clearTimer,
      16,
    );

    expect(scheduler.pending).toBe(false);
    // Five rapid redraw requests schedule only one timer.
    for (let i = 0; i < 5; i += 1) scheduler.request();
    expect(scheduler.pending).toBe(true);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(16);
    expect(renders).toBe(0);

    // Firing the timer executes renderFn exactly once.
    timers[0]!.fn();
    expect(renders).toBe(1);
    expect(scheduler.pending).toBe(false);

    // Flush cancels the pending timer and renders immediately once.
    scheduler.request();
    scheduler.request();
    expect(timers).toHaveLength(2);
    scheduler.flush();
    expect(timers[1]!.cancelled).toBe(true);
    expect(renders).toBe(2);
    expect(scheduler.pending).toBe(false);

    // Flush when idle does not render unless forced.
    scheduler.flush();
    expect(renders).toBe(2);
    scheduler.flush(true);
    expect(renders).toBe(3);

    // Cancel clears pending timer without rendering.
    scheduler.request();
    expect(timers).toHaveLength(3);
    scheduler.cancel();
    expect(timers[2]!.cancelled).toBe(true);
    expect(scheduler.pending).toBe(false);
    expect(renders).toBe(3);

    // Re-entrant request() inside renderFn schedules a follow-up frame rather than dropping it.
    let reentrantCount = 0;
    const reentrant = createFrameScheduler(
      () => {
        reentrantCount += 1;
        if (reentrantCount === 1) reentrant.request();
      },
      setTimer,
      clearTimer,
      16,
    );
    reentrant.request();
    timers[timers.length - 1]!.fn();
    expect(reentrantCount).toBe(1);
    expect(reentrant.pending).toBe(true);
    timers[timers.length - 1]!.fn();
    expect(reentrantCount).toBe(2);
    expect(reentrant.pending).toBe(false);
  });
});

describe('widgets', () => {
  it('drawHeaderBar and drawStatusBadge render brand, subtitle, meta and status pill', () => {
    const cells = new Grid(60, 2);
    drawHeaderBar(cells, 0, {
      title: 'InventArch',
      subtitle: 'workspace/notes',
      meta: 'v3.13.1',
      badge: { status: 'refreshing', label: 'refreshing…' },
    });
    const used = drawStatusBadge(cells, 1, 1, { status: 'ok' });
    expect(used).toBe(4);
    expect(cells.lines()[0]).toContain('InventArch · workspace/notes');
    expect(cells.lines()[0]).toContain('v3.13.1');
    expect(cells.lines()[0]).toContain('refreshing…');
    expect(cells.lines()[1]).toBe('  OK');
    expect(cells.row(0, true, 'truecolor')).toContain(sgrFor(THEME.headerBar, 'truecolor'));
  });
  it('drawKeyBar renders key hints and optional notice without overflowing', () => {
    const cells = new Grid(55, 1);
    drawKeyBar(cells, 0, {
      hints: [
        { key: '↑↓', label: 'move' },
        { key: 'enter', label: 'run' },
        { key: 'q', label: 'quit' },
      ],
      notice: 'Paste suppressed',
      ascii: true,
    });
    expect(cells.lines()[0]).toContain('enter run');
    expect(cells.lines()[0]).toContain('[Paste suppressed]');
  });
  it('drawTextPrompt handles explicit cursor, horizontal scroll, errors and paste-suppressed banner', () => {
    // Cursor at end with error
    const withError = new Grid(56, 1);
    const endLayout = drawTextPrompt(withError, 0, {
      label: 'Kit',
      value: 'ia-kb',
      cursor: 5,
      error: 'Unknown kit',
      ascii: true,
    });
    expect(withError.lines()[0]).toContain('Kit: ia-kb_');
    expect(withError.lines()[0]).toContain('Unknown kit');
    expect(endLayout.scrollStart).toBe(0);

    // Mid-string cursor in NO_COLOR shows explicit non-color caret
    const noColorMid = new Grid(44, 1);
    drawTextPrompt(noColorMid, 0, {
      label: 'Path',
      value: 'abcdef',
      cursor: 2,
      color: false,
      ascii: true,
    });
    expect(noColorMid.lines()[0]).toContain('Path: ab|cdef');

    // Horizontal scrolling keeps cursor visible when value exceeds field width
    const scrolled = new Grid(36, 1);
    const longValue = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const scrollLayout = drawTextPrompt(scrolled, 0, {
      label: 'Dir',
      value: longValue,
      cursor: longValue.length - 1,
      hint: 'enter',
      ascii: true,
    });
    expect(scrollLayout.scrollStart).toBeGreaterThan(0);
    expect(scrolled.lines()[0]).toContain('~');
    expect(scrolled.lines()[0]).toContain('9');

    // Paste-suppressed indicator takes precedence over validation error and hint
    const paste = new Grid(72, 1);
    drawTextPrompt(paste, 0, {
      label: 'Dir',
      value: '/tmp',
      cursor: 4,
      error: 'Should be hidden',
      pasteSuppressed: true,
      ascii: true,
    });
    expect(paste.lines()[0]).toContain('Paste suppressed');
    expect(paste.lines()[0]).not.toContain('Should be hidden');

    // Control characters injected into prompt value are sanitized cleanly
    const unsafe = new Grid(40, 1);
    drawTextPrompt(unsafe, 0, {
      label: 'Cmd',
      value: `ok${ESC}[2J`,
      cursor: 2,
      ascii: true,
    });
    expect(unsafe.row(0, false)).not.toContain(ESC);
    expect(unsafe.lines()[0]).toContain('ok?[2J');
  });
  it('drawScrollablePane draws box, focus cues, clamped slice and overflowing scrollbar', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ text: `item-${i}` }));

    // Overflowing focused pane with out-of-bounds offset clamps to maxOffset and renders scrollbar
    const overflowing = new Grid(32, 6);
    const layout = drawScrollablePane(
      overflowing,
      { x: 0, y: 0, width: 32, height: 6 },
      {
        title: 'Details',
        focused: true,
        lines: items,
        scrollOffset: 99,
      },
    );
    expect(layout.viewportHeight).toBe(4);
    expect(layout.maxOffset).toBe(6);
    expect(layout.clampedOffset).toBe(6);
    expect(layout.overflowing).toBe(true);
    expect(overflowing.lines()[0]).toContain('◆ Details');
    expect(overflowing.lines()[0]).toContain('[ACTIVE]');
    expect(overflowing.lines()[1]).toContain('item-6');
    expect(overflowing.lines()[4]).toContain('item-9');
    // Scrollbar thumb is at the bottom of the 4-row interior
    expect(overflowing.lines()[4]).toContain('█');

    // Non-overflowing unfocused pane stays at offset 0 and omits scrollbar
    const fits = new Grid(32, 6);
    const fitsLayout = drawScrollablePane(
      fits,
      { x: 0, y: 0, width: 32, height: 6 },
      {
        title: 'Details',
        focused: false,
        lines: items.slice(0, 2),
        scrollOffset: 5,
      },
    );
    expect(fitsLayout.clampedOffset).toBe(0);
    expect(fitsLayout.maxOffset).toBe(0);
    expect(fitsLayout.overflowing).toBe(false);
    expect(fits.lines()[0]).toMatch(/^╭─ Details ─+╮$/);
    expect(fits.lines()[1]).toContain('item-0');
    expect(fits.lines()[2]).toContain('item-1');
    expect(fits.lines().join('\n')).not.toContain('█');

    // Empty pane renders emptyText; full-row fillStyle preserves background across prefixed items
    const empty = new Grid(28, 4);
    drawScrollablePane(
      empty,
      { x: 0, y: 0, width: 28, height: 4 },
      {
        title: 'Kits',
        focused: false,
        lines: [],
        scrollOffset: 0,
        emptyText: 'No kits installed',
        ascii: true,
      },
    );
    expect(empty.lines()[1]).toContain('No kits installed');

    const highlighted = new Grid(28, 4);
    drawScrollablePane(
      highlighted,
      { x: 0, y: 0, width: 28, height: 4 },
      {
        title: 'List',
        focused: true,
        lines: [{ prefix: '›', text: 'Selected', fillStyle: THEME.selection }],
        scrollOffset: 0,
      },
    );
    expect(highlighted.row(1, true, 'truecolor')).toContain('48;2;19;50;44');
  });
});
