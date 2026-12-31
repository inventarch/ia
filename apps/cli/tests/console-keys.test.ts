/**
 * The console's key decoder (console/keys.ts). It is fed by a stream decoded as UTF-8 (`setEncoding('utf8')`), which
 * owns byte splits, so a multi-byte character always arrives whole; escape sequences can still arrive split across
 * chunks, and the decoder holds an incomplete one until the next chunk or the escape timer's `flush()`.
 */
import { describe, expect, it } from 'vitest';
import type { Input, Key } from '../src/console/keys.js';
import { KeyDecoder, PASTE_END, PASTE_LIMIT, PASTE_START } from '../src/console/keys.js';

const key = (name: Key): Input => ({ kind: 'key', key: name });
const text = (value: string): Input => ({ kind: 'text', text: value });
const decode = (chunks: readonly string[], mode: 'keys' | 'text' = 'keys'): Input[] => {
  const decoder = new KeyDecoder();
  decoder.mode = mode;
  return chunks.flatMap((chunk) => decoder.push(chunk));
};

describe('keys mode', () => {
  it.each([
    ['\x1b[A', 'up'],
    ['\x1bOA', 'up'],
    ['k', 'up'],
    ['\x1b[B', 'down'],
    ['\x1bOB', 'down'],
    ['j', 'down'],
    ['\x1b[C', 'right'],
    ['\x1bOC', 'right'],
    ['\x1b[D', 'left'],
    ['\x1bOD', 'left'],
    ['\x1b[H', 'home'],
    ['\x1bOH', 'home'],
    ['\x1b[1~', 'home'],
    ['\x1b[7~', 'home'],
    ['\x1b[F', 'end'],
    ['\x1bOF', 'end'],
    ['\x1b[4~', 'end'],
    ['\x1b[8~', 'end'],
    ['\x1b[3~', 'delete'],
    ['\x1b[5~', 'page-up'],
    ['\x1b[6~', 'page-down'],
    ['\x1b[Z', 'shift-tab'],
    ['\r', 'enter'],
    ['\n', 'enter'],
    ['\t', 'tab'],
    [' ', 'space'],
    ['q', 'quit'],
    ['?', 'help'],
    ['r', 'refresh'],
    ['a', 'select-all'],
    ['b', 'batch'],
    ['f', 'find'],
    ['/', 'palette'],
    ['[', 'prev-tab'],
    [']', 'next-tab'],
    ['1', 'tab-1'],
    ['2', 'tab-2'],
    ['3', 'tab-3'],
    ['4', 'tab-4'],
    ['5', 'tab-5'],
    ['6', 'tab-6'],
    ['s', 'scrollback'],
    ['\x01', 'ctrl-a'],
    ['\x03', 'interrupt'],
    ['\x05', 'ctrl-e'],
    ['\x0b', 'ctrl-k'],
    ['\x15', 'ctrl-u'],
    ['\x17', 'ctrl-w'],
    ['\x7f', 'backspace'],
    ['\b', 'backspace'],
    ['x', 'other'],
    ['0', 'other'],
    ['7', 'other'],
    ['9', 'other'],
    ['S', 'other'],
    ['🚀', 'other'],
    ['\x1bOP', 'other'],
    ['\x1b[15~', 'other'],
  ] as const)('%j is %s', (chunk, name) => {
    expect(decode([chunk])).toEqual([key(name)]);
  });
  it.each([
    ['\x1b[1;2A', 'up'],
    ['\x1b[1;5A', 'up'],
    ['\x1b[1;5B', 'down'],
    ['\x1b[1;5C', 'right'],
    ['\x1b[1;5D', 'left'],
    ['\x1b[1;2H', 'home'],
    ['\x1b[1;5F', 'end'],
    ['\x1b[1;2Z', 'shift-tab'],
    ['\x1b[1;5~', 'home'],
    ['\x1b[3;5~', 'delete'],
    ['\x1b[4;2~', 'end'],
    ['\x1b[5;5~', 'page-up'],
    ['\x1b[6;5~', 'page-down'],
    ['\x1b[1;5:1A', 'up'],
    ['\x1b[1;5:2C', 'right'],
    ['\x1b[3;1:2~', 'delete'],
    // Kitty release events (event-type 3) must not fire duplicate actions.
    ['\x1b[1;1:3A', 'other'],
    ['\x1b[3;1:3~', 'other'],
  ] as const)('CSI-parameterized / modified sequence %j is %s', (chunk, name) => {
    expect(decode([chunk])).toEqual([key(name)]);
  });
  it.each([
    ['\x1b[13u', 'enter'],
    ['\x1b[13;1u', 'enter'],
    ['\x1b[27u', 'escape'],
    ['\x1b[27;1u', 'escape'],
    ['\x1b[9u', 'tab'],
    ['\x1b[9;2u', 'shift-tab'],
    ['\x1b[127u', 'backspace'],
    ['\x1b[97;5u', 'ctrl-a'],
    ['\x1b[99;5u', 'interrupt'],
    ['\x1b[101;5u', 'ctrl-e'],
    ['\x1b[107;5u', 'ctrl-k'],
    ['\x1b[117;5u', 'ctrl-u'],
    ['\x1b[119;5u', 'ctrl-w'],
    // NumLock (128) + Ctrl (4) + 1 = 133 still maps Ctrl-C safely.
    ['\x1b[99;133u', 'interrupt'],
    // Kitty key release and unsupported modifier combinations stay 'other'.
    ['\x1b[13;1:3u', 'other'],
    ['\x1b[99;5:3u', 'other'],
    ['\x1b[99;3u', 'other'],
    ['\x1b[13;2u', 'other'],
  ] as const)('Kitty CSI-u sequence %j is %s', (chunk, name) => {
    expect(decode([chunk])).toEqual([key(name)]);
  });
  it('a chunk holding several keys', () => {
    expect(decode(['jjk\r'])).toEqual([key('down'), key('down'), key('up'), key('enter')]);
    expect(decode(['\r\n'])).toEqual([key('enter')]);
    expect(decode(['\x1b[1;5Cq'])).toEqual([key('right'), key('quit')]);
    expect(decode(['/[123456]s'])).toEqual([
      key('palette'),
      key('prev-tab'),
      key('tab-1'),
      key('tab-2'),
      key('tab-3'),
      key('tab-4'),
      key('tab-5'),
      key('tab-6'),
      key('next-tab'),
      key('scrollback'),
    ]);
  });
  it('ESC [ starts CSI and does not emit prev-tab', () => {
    const decoder = new KeyDecoder();
    expect(decoder.push('\x1b[')).toEqual([]);
    expect(decoder.pending()).toBe(true);
    expect(decoder.push('A')).toEqual([key('up')]);
    expect(decoder.push('[')).toEqual([key('prev-tab')]);
  });
  it('an arrow split across two chunks is one up key', () => {
    expect(decode(['\x1b', '[A'])).toEqual([key('up')]);
    expect(decode(['\x1b', '[', 'A'])).toEqual([key('up')]);
    expect(decode(['j\x1b', '[Aj'])).toEqual([key('down'), key('up'), key('down')]);
    expect(decode(['\x1b[1;', '5D'])).toEqual([key('left')]);
    expect(decode(['\x1b[99;', '5u'])).toEqual([key('interrupt')]);
  });
  it('a lone ESC is held, then Escape on flush', () => {
    const decoder = new KeyDecoder();
    expect(decoder.push('\x1b')).toEqual([]);
    expect(decoder.pending()).toBe(true);
    expect(decoder.flush()).toEqual([key('escape')]);
    expect(decoder.pending()).toBe(false);
    expect(decoder.flush()).toEqual([]);
  });
  it('ESC then j in one chunk is not Escape', () => {
    const inputs = decode(['\x1bj']);
    expect(inputs).toEqual([key('other')]);
    expect(inputs).not.toContainEqual(key('escape'));
    expect(inputs).not.toContainEqual(key('down'));
  });
  it('a page-down split at the tilde', () => {
    expect(decode(['\x1b[6', '~'])).toEqual([key('page-down')]);
  });
  it('an unknown CSI is one other, with no stray letters', () => {
    expect(decode(['\x1b[1;5Pq'])).toEqual([key('other'), key('quit')]);
    expect(decode(['\x1b[20', '9~'])).toEqual([key('other')]);
    expect(decode(['\x1b[?1004Iq'])).toEqual([key('other'), key('quit')]);
  });
  it('a partial sequence at flush is dropped as other', () => {
    const decoder = new KeyDecoder();
    expect(decoder.push('\x1b[1;')).toEqual([]);
    expect(decoder.pending()).toBe(true);
    expect(decoder.flush()).toEqual([key('other')]);
  });
});

describe('text mode', () => {
  it('a pasted run is one text input; j and q are text; backspace; enter', () => {
    expect(decode(['acme/kit@1.2'], 'text')).toEqual([text('acme/kit@1.2')]);
    expect(decode(['jkqabfr? '], 'text')).toEqual([text('jkqabfr? ')]);
    expect(decode(['/[123456]s'], 'text')).toEqual([text('/[123456]s')]);
    expect(decode(['ab\x7fc\r'], 'text')).toEqual([text('ab'), key('backspace'), text('c'), key('enter')]);
    expect(decode(['\b', '\n', '\x03'], 'text')).toEqual([key('backspace'), key('enter'), key('interrupt')]);
    expect(decode(['\x1b[A', '\x1b[B', '\x1b[5~', '\x1b[6~'], 'text')).toEqual([
      key('up'),
      key('down'),
      key('page-up'),
      key('page-down'),
    ]);
  });
  it('decodes cursor and line-editing keys while swallowing non-editing escape sequences', () => {
    expect(
      decode(
        [
          'ab\x1b[D\x1b[C\x1b[H\x1b[F\x1b[3~\x01\x05\x15\x17\x0b\x1b[1;5D\x1b[1;5C\x1bOH\x1bOF\x1b[1~\x1b[4~\x1b[7~\x1b[8~',
        ],
        'text',
      ),
    ).toEqual([
      text('ab'),
      key('left'),
      key('right'),
      key('home'),
      key('end'),
      key('delete'),
      key('ctrl-a'),
      key('ctrl-e'),
      key('ctrl-u'),
      key('ctrl-w'),
      key('ctrl-k'),
      key('left'),
      key('right'),
      key('home'),
      key('end'),
      key('home'),
      key('end'),
      key('home'),
      key('end'),
    ]);
    // Kitty CSI-u editing keys decode cleanly in text mode too.
    expect(decode(['\x1b[27u\x1b[13u\x1b[127u\x1b[99;5u\x1b[117;5u\x1b[119;5u'], 'text')).toEqual([
      key('escape'),
      key('enter'),
      key('backspace'),
      key('interrupt'),
      key('ctrl-u'),
      key('ctrl-w'),
    ]);
    // Vertical navigation escape sequences decode cleanly in text mode (for palette selection and modal scrolling);
    // unsupported escape sequences stay 'other'; raw tab is a key event, never inserted text.
    expect(decode(['\x1b[A\x1b[B\x1b[1;5A\x1b[5~\x1b[6~\x1b[Z\x1b[9u\x1bOP\x1bj\t'], 'text')).toEqual([
      key('up'),
      key('down'),
      key('up'),
      key('page-up'),
      key('page-down'),
      key('other'),
      key('other'),
      key('other'),
      key('other'),
      key('tab'),
    ]);
  });
  it('Esc cancels after flush', () => {
    const decoder = new KeyDecoder();
    decoder.mode = 'text';
    expect(decoder.push('ab\x1b')).toEqual([text('ab')]);
    expect(decoder.flush()).toEqual([key('escape')]);
  });
  it('a multi-byte character fed whole is one text input', () => {
    expect(decode(['用户🚀'], 'text')).toEqual([text('用户🚀')]);
    expect(decode(['é'], 'text')).toEqual([text('é')]);
  });
});

describe('bracketed paste', () => {
  const START = PASTE_START,
    END = PASTE_END;
  it('a pasted payload is never a command: ignored in keys mode, text in text mode', () => {
    expect(decode([`${START}q\r${END}`])).toEqual([]);
    expect(decode([`${START}/[123456]s${END}`])).toEqual([]);
    expect(decode([`${START}/[123456]s${END}`], 'text')).toEqual([text('/[123456]s')]);
    expect(decode([`${START}jjk\r\x1b[A${END}j`])).toEqual([key('down')]);
    expect(decode([`${START}acme/kit\r\n${END}`], 'text')).toEqual([text('acme/kit')]);
    expect(decode([`ab${START}cd${END}\r`], 'text')).toEqual([text('abcd'), key('enter')]);
  });
  it('a paste split across chunks, its end marker included, is held until it ends', () => {
    const decoder = new KeyDecoder();
    decoder.mode = 'text';
    expect(decoder.push(`${START}ac`)).toEqual([]);
    expect(decoder.isPasteSuppressed()).toBe(true);
    expect(decoder.push('me\x1b[20')).toEqual([]);
    expect(decoder.push('1~\r')).toEqual([text('acme'), key('enter')]);
    expect(decoder.isPasteSuppressed()).toBe(false);
    const keys = new KeyDecoder();
    expect(keys.push(`${START}q`)).toEqual([]);
    expect(keys.push(`\r${END}q`)).toEqual([key('quit')]);
  });
  it('a paste abandoned by the idle flush stays discarded up to its end marker; a late payload never acts', () => {
    const keys = new KeyDecoder();
    expect(keys.push(`${START}q\r`)).toEqual([]);
    // The console arms its escape timer while a paste is open, so a paste that never ends cannot run anything.
    expect(keys.pending()).toBe(true);
    expect(keys.isPasteSuppressed()).toBe(true);
    expect(keys.flush()).toEqual([]);
    expect(keys.isPasteSuppressed()).toBe(true);
    expect(keys.isPasteAbandoned()).toBe(true);
    // The re-review's case: the rest of the payload arrives after the flush. It is dropped, never Enter or Quit.
    expect(keys.push('\rq')).toEqual([]);
    expect(keys.pending()).toBe(false);
    expect(keys.flush()).toEqual([]);
    // A partial end marker survives a flush and completes in the next chunk.
    expect(keys.push('j\x1b[20')).toEqual([]);
    expect(keys.flush()).toEqual([]);
    expect(keys.push('1~q')).toEqual([key('quit')]);
    expect(keys.isPasteSuppressed()).toBe(false);
    expect(keys.isPasteAbandoned()).toBe(false);
    const typed = new KeyDecoder();
    typed.mode = 'text';
    expect(typed.push(`${START}abc`)).toEqual([]);
    expect(typed.flush()).toEqual([]);
    expect(typed.push('x\r')).toEqual([]);
    expect(typed.push(`${END}x\r`)).toEqual([text('x'), key('enter')]);
  });
  it('Ctrl-C is the one key read while an abandoned paste waits for its end', () => {
    const keys = new KeyDecoder();
    expect(keys.push(`${START}q`)).toEqual([]);
    expect(keys.flush()).toEqual([]);
    expect(keys.push('q\x03\r')).toEqual([key('interrupt')]);
    expect(keys.push('q')).toEqual([]);
    expect(keys.push(`${END}\x03q`)).toEqual([key('interrupt'), key('quit')]);
  });
  it('an oversized paste is discarded, never executed, and keys resume after it', () => {
    expect(PASTE_LIMIT).toBe(64 * 1024);
    const keys = new KeyDecoder();
    expect(keys.push(`${START}${'q'.repeat(PASTE_LIMIT + 1)}`)).toEqual([]);
    expect(keys.isPasteSuppressed()).toBe(true);
    expect(keys.push(`q\r${END}j`)).toEqual([key('down')]);
    expect(keys.isPasteSuppressed()).toBe(false);
    const typed = new KeyDecoder();
    typed.mode = 'text';
    expect(typed.push(`${START}${'a'.repeat(PASTE_LIMIT)}b${END}c`)).toEqual([text('c')]);
    const endless = new KeyDecoder();
    expect(endless.push(`${START}${'q'.repeat(PASTE_LIMIT + 10)}`)).toEqual([]);
    expect(endless.push('q\r'.repeat(10))).toEqual([]);
    expect(endless.flush()).toEqual([]);
    expect(endless.push('q')).toEqual([]);
    expect(endless.push(`${END}q`)).toEqual([key('quit')]);
  });
  it('the paste markers split across chunks still open and close a paste', () => {
    expect(decode(['\x1b[20', '0~q\r', END])).toEqual([]);
  });
  it('Decision 1: preserves abandoned paste across mode/overlay transitions until split PASTE_END, then resumes genuine input', () => {
    const decoder = new KeyDecoder();
    decoder.mode = 'text';
    expect(decoder.isPasteSuppressed()).toBe(false);
    // Start bracketed paste while an overlay/text prompt is open.
    expect(decoder.push(`${START}partial`)).toEqual([]);
    expect(decoder.isPasteSuppressed()).toBe(true);
    // Close overlay and switch mode back to keys; paste state must stay intact.
    decoder.mode = 'keys';
    expect(decoder.isPasteSuppressed()).toBe(true);
    // Escape timeout fires and abandons the unterminated paste.
    expect(decoder.flush()).toEqual([]);
    expect(decoder.isPasteSuppressed()).toBe(true);
    expect(decoder.isPasteAbandoned()).toBe(true);
    // Delayed confirmation / command bytes arrive across further mode switches: zero emissions.
    expect(decoder.push('y')).toEqual([]);
    decoder.mode = 'text';
    expect(decoder.push('\r')).toEqual([]);
    decoder.mode = 'keys';
    expect(decoder.push('q\r')).toEqual([]);
    // Split PASTE_END survives flush, mode toggle, and transient/child reset helpers.
    expect(decoder.push('\x1b[20')).toEqual([]);
    expect(decoder.flush()).toEqual([]);
    decoder.mode = 'text';
    decoder.resetTransient();
    decoder.resetAfterChild();
    decoder.mode = 'keys';
    expect(decoder.isPasteSuppressed()).toBe(true);
    // Completing the split marker ends suppression and immediately allows genuine input.
    expect(decoder.push('1~j')).toEqual([key('down')]);
    expect(decoder.isPasteSuppressed()).toBe(false);
    expect(decoder.isPasteAbandoned()).toBe(false);
    expect(decoder.push('\x1b[C')).toEqual([key('right')]);
  });
  it('Decision 1: Ctrl-C remains readable as interrupt when no PASTE_END ever arrives, even across mode changes', () => {
    const decoder = new KeyDecoder();
    decoder.mode = 'text';
    expect(decoder.push(`${START}stuck`)).toEqual([]);
    decoder.mode = 'keys';
    expect(decoder.flush()).toEqual([]);
    expect(decoder.isPasteSuppressed()).toBe(true);
    expect(decoder.push('y\rq')).toEqual([]);
    expect(decoder.push('\x03')).toEqual([key('interrupt')]);
    // Still suppressed until an end marker arrives; another Ctrl-C still exits cleanly.
    decoder.mode = 'text';
    expect(decoder.isPasteSuppressed()).toBe(true);
    expect(decoder.push('abc\r\x03')).toEqual([key('interrupt')]);
  });
  it('resetTransient and resetAfterChild clear only non-paste partial CSI fragments and never active or abandoned paste', () => {
    // Non-paste partial CSI fragment is cleared.
    const idle = new KeyDecoder();
    expect(idle.push('\x1b[1;')).toEqual([]);
    expect(idle.pending()).toBe(true);
    idle.resetTransient();
    expect(idle.pending()).toBe(false);
    expect(idle.push('q')).toEqual([key('quit')]);

    expect(idle.push('\x1b')).toEqual([]);
    expect(idle.pending()).toBe(true);
    idle.resetAfterChild();
    expect(idle.pending()).toBe(false);
    expect(idle.push('j')).toEqual([key('down')]);

    // Active open paste and partial PASTE_END are NEVER cleared.
    const active = new KeyDecoder();
    active.mode = 'text';
    expect(active.push(`${START}hello\x1b[20`)).toEqual([]);
    active.resetTransient();
    active.resetAfterChild();
    expect(active.isPasteSuppressed()).toBe(true);
    expect(active.push('1~')).toEqual([text('hello')]);
    expect(active.isPasteSuppressed()).toBe(false);
  });
});
