/**
 * The console's key decoder (consumer CLI contract §6). It buffers: an escape sequence split across stdin chunks (`\x1b` then
 * `[A`) is one key, never Escape followed by letters, because a chunk ending in an incomplete sequence is held until
 * the next chunk or until the caller's escape timer calls `flush()`, which reads a lone ESC as Escape. In `text` mode,
 * used while a one-line input, command palette, or inline confirmation prompt is open, printable characters are text
 * (so `j` or `q` are typed, not commands), editing and vertical navigation escape sequences (`up`, `down`, `left`,
 * `right`, `home`, `end`, `page-up`, `page-down`, `delete`, `backspace`, `ctrl-a`, `ctrl-e`, `ctrl-u`, `ctrl-w`,
 * `ctrl-k`, `enter`, `escape`, `interrupt`) emit `Key` events, and other escape sequences are swallowed as `other`. The
 * stream feeding it is decoded as UTF-8, which owns byte splits: a multi-byte character always arrives whole.
 *
 * Decision 1 (strict paste isolation): switching `mode` or opening/closing overlays never clears active `paste`,
 * `overflow`, `abandoned`, or a held partial `PASTE_END` buffer. `resetTransient()` and `resetAfterChild()` clear only
 * a buffered non-paste partial escape fragment, leaving any active or abandoned paste suppression intact. While a paste
 * is abandoned, only Ctrl-C (`\x03` -> `interrupt`) is read until `PASTE_END` arrives.
 */
export type Key =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'page-up'
  | 'page-down'
  | 'enter'
  | 'tab'
  | 'shift-tab'
  | 'space'
  | 'escape'
  | 'backspace'
  | 'delete'
  | 'ctrl-a'
  | 'ctrl-e'
  | 'ctrl-u'
  | 'ctrl-w'
  | 'ctrl-k'
  | 'quit'
  | 'help'
  | 'refresh'
  | 'select-all'
  | 'batch'
  | 'find'
  | 'palette'
  | 'prev-tab'
  | 'next-tab'
  | 'tab-1'
  | 'tab-2'
  | 'tab-3'
  | 'tab-4'
  | 'tab-5'
  | 'tab-6'
  | 'scrollback'
  | 'interrupt'
  | 'other';
export type Input = { readonly kind: 'key'; readonly key: Key } | { readonly kind: 'text'; readonly text: string };
export type Mode = 'keys' | 'text';

const LETTERS: Readonly<Record<string, Key>> = {
  k: 'up',
  j: 'down',
  q: 'quit',
  '?': 'help',
  r: 'refresh',
  a: 'select-all',
  b: 'batch',
  f: 'find',
  '/': 'palette',
  '[': 'prev-tab',
  ']': 'next-tab',
  '1': 'tab-1',
  '2': 'tab-2',
  '3': 'tab-3',
  '4': 'tab-4',
  '5': 'tab-5',
  '6': 'tab-6',
  s: 'scrollback',
  ' ': 'space',
};
const CTRL_KEYS: Readonly<Record<string, Key>> = {
  '\x01': 'ctrl-a',
  '\x03': 'interrupt',
  '\x05': 'ctrl-e',
  '\x08': 'backspace',
  '\x09': 'tab',
  '\x0b': 'ctrl-k',
  '\x15': 'ctrl-u',
  '\x17': 'ctrl-w',
  '\x7f': 'backspace',
};
const SS3_KEYS: Readonly<Record<string, Key>> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
};
const CSI_FINAL_KEYS: Readonly<Record<string, Key>> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'shift-tab',
};
const CSI_TILDE_KEYS: Readonly<Record<string, Key>> = {
  '1': 'home',
  '3': 'delete',
  '4': 'end',
  '5': 'page-up',
  '6': 'page-down',
  '7': 'home',
  '8': 'end',
};
/** Escape-decoded keys permitted in `text` mode; all other escape sequences are swallowed as `other`. */
const TEXT_EDITING_KEYS: ReadonlySet<Key> = new Set<Key>([
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'page-up',
  'page-down',
  'delete',
  'backspace',
  'ctrl-a',
  'ctrl-e',
  'ctrl-u',
  'ctrl-w',
  'ctrl-k',
  'enter',
  'escape',
  'interrupt',
]);
const key = (name: Key): Input => ({ kind: 'key', key: name });

/** Parses an xterm/Kitty modifier parameter such as `5`, `2`, `5:1`, `5:2`, or `5:3` (release). */
function parseModifier(param: string): { readonly modifier: number; readonly release: boolean } | null {
  if (param === '') return { modifier: 1, release: false };
  const parts = param.split(':');
  if (parts.length > 2) return null;
  const modPart = parts[0]!;
  if (modPart !== '' && !/^\d+$/.test(modPart)) return null;
  const modifier = modPart === '' ? 1 : Number(modPart);
  if (!Number.isSafeInteger(modifier) || modifier < 1) return null;
  if (parts.length === 2) {
    const eventPart = parts[1]!;
    if (!/^\d+$/.test(eventPart)) return null;
    const eventType = Number(eventPart);
    // Kitty keyboard protocol event types: 1 = press, 2 = repeat, 3 = release.
    if (eventType === 3) return { modifier, release: true };
    if (eventType !== 1 && eventType !== 2) return null;
  }
  return { modifier, release: false };
}

/** Decodes safe, unambiguous Kitty CSI-u sequences (`CSI codepoint[:...] [; modifiers[:event]] [; text] u`). */
function decodeCsiU(body: string): Key {
  const parts = body.split(';');
  if (parts.length < 1 || parts.length > 3) return 'other';
  const codePart = parts[0]!.split(':')[0]!;
  if (!/^\d+$/.test(codePart)) return 'other';
  const codepoint = Number(codePart);
  if (!Number.isSafeInteger(codepoint)) return 'other';
  const mod = parts.length >= 2 ? parseModifier(parts[1]!) : { modifier: 1, release: false };
  if (mod === null || mod.release) return 'other';
  // Strip CapsLock (64) and NumLock (128) lock bits; keep Shift(1), Alt(2), Ctrl(4), Super(8), Hyper(16), Meta(32).
  const mask = (mod.modifier - 1) & 0x3f;
  if (mask === 0) {
    if (codepoint === 13) return 'enter';
    if (codepoint === 27) return 'escape';
    if (codepoint === 9) return 'tab';
    if (codepoint === 127 || codepoint === 8) return 'backspace';
    return 'other';
  }
  if (mask === 1 && codepoint === 9) return 'shift-tab';
  if (mask === 4) {
    if (codepoint === 97) return 'ctrl-a';
    if (codepoint === 99) return 'interrupt';
    if (codepoint === 101) return 'ctrl-e';
    if (codepoint === 107) return 'ctrl-k';
    if (codepoint === 117) return 'ctrl-u';
    if (codepoint === 119) return 'ctrl-w';
  }
  return 'other';
}

/** Decodes a complete escape sequence (excluding bracketed paste markers, which `push()` intercepts first). */
function decodeSequence(sequence: string): Key {
  if (sequence.length < 2 || sequence[0] !== '\x1b') return 'other';
  const second = sequence[1]!;
  if (second === 'O') return sequence.length === 3 ? (SS3_KEYS[sequence[2]!] ?? 'other') : 'other';
  if (second !== '[') return 'other';
  const final = sequence[sequence.length - 1]!;
  const finalCode = final.charCodeAt(0);
  if (finalCode < 0x40 || finalCode > 0x7e) return 'other';
  const body = sequence.slice(2, -1);
  if (!/^[0-9;:]*$/.test(body)) return 'other';
  if (final === 'u') return decodeCsiU(body);
  if (final === '~') {
    const parts = body.split(';');
    if (parts.length < 1 || parts.length > 2) return 'other';
    const mapped = CSI_TILDE_KEYS[parts[0]!];
    if (mapped === undefined) return 'other';
    if (parts.length === 2) {
      const mod = parseModifier(parts[1]!);
      if (mod === null || mod.release) return 'other';
    }
    return mapped;
  }
  const nav = CSI_FINAL_KEYS[final];
  if (nav === undefined) return 'other';
  if (body === '') return nav;
  const parts = body.split(';');
  if (parts.length > 2) return 'other';
  if (parts[0] !== '' && parts[0] !== '1') return 'other';
  if (parts.length === 2) {
    const mod = parseModifier(parts[1]!);
    if (mod === null || mod.release) return 'other';
  }
  return nav;
}

/** The length of the escape sequence at the start of `text`, or 0 when it is incomplete. */
function sequenceLength(text: string): number {
  if (text.length < 2) return 0;
  const second = text[1]!;
  if (second === '[') {
    // CSI: parameter bytes 0x30-0x3F, intermediate bytes 0x20-0x2F, then one final byte 0x40-0x7E.
    for (let index = 2; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code >= 0x40 && code <= 0x7e) return index + 1;
      if (code < 0x20 || code > 0x3f) return index;
    }
    return 0;
  }
  if (second === 'O') return text.length >= 3 ? 3 : 0;
  // ESC and any other character (alt and a key) is one key.
  return 2;
}

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';
/**
 * The most a bracketed paste may hold, in UTF-16 code units (so up to 64 Ki characters, up to 256 KiB of UTF-8); past
 * it the paste is discarded, never run, up to its end marker.
 */
export const PASTE_LIMIT = 64 * 1024;
/** A pasted payload as text: control characters (line breaks included) dropped, so a paste never submits. */
const pastedText = (payload: string): string => payload.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
/** How many characters at the end of `text` could be the start of `marker`. */
function partialMarker(text: string, marker: string): number {
  for (let length = Math.min(marker.length - 1, text.length); length > 0; length -= 1)
    if (text.endsWith(marker.slice(0, length))) return length;
  return 0;
}

export class KeyDecoder {
  mode: Mode = 'keys';
  private buffer = '';
  /** The payload of a bracketed paste that has started and not yet ended, or null. */
  private paste: string | null = null;
  /** The open paste outgrew `PASTE_LIMIT`: its payload is dropped up to its end marker. */
  private overflow = false;
  /**
   * A paste the escape timer abandoned: everything is dropped up to its end marker, since a delayed payload cannot be
   * told from typing, except Ctrl-C, which is still `interrupt` (it quits or cancels; it never runs anything).
   */
  private abandoned = false;
  /**
   * Every complete key in the buffer and this chunk; an incomplete escape sequence stays buffered. A bracketed paste
   * (the console turns the mode on) is never a key: its payload is text in text mode and ignored in keys mode, so a
   * pasted `q` or line break neither quits nor runs anything. A paste is bounded: past `PASTE_LIMIT` its payload is
   * discarded, and one still open when the escape timer flushes is abandoned and discarded up to its end marker, with
   * only Ctrl-C read meanwhile, so a paste that never ends cannot run anything and can always be left by Ctrl-C.
   */
  push(chunk: string): readonly Input[] {
    this.buffer += chunk;
    const out: Input[] = [];
    let text = '';
    const emit = (input: Input): void => {
      if (text !== '') out.push({ kind: 'text', text });
      text = '';
      out.push(input);
    };
    while (this.buffer.length > 0) {
      if (this.abandoned) {
        const end = this.buffer.indexOf(PASTE_END);
        const interrupt = this.buffer.indexOf('\x03');
        if (interrupt !== -1 && (end === -1 || interrupt < end)) {
          emit(key('interrupt'));
          this.buffer = this.buffer.slice(interrupt + 1);
          continue;
        }
        if (end === -1) {
          // Hold what could be the start of the end marker; the rest is dropped.
          this.buffer = this.buffer.slice(this.buffer.length - partialMarker(this.buffer, PASTE_END));
          break;
        }
        this.abandoned = false;
        this.buffer = this.buffer.slice(end + PASTE_END.length);
        continue;
      }
      if (this.paste !== null) {
        const end = this.buffer.indexOf(PASTE_END);
        if (end === -1) {
          // Hold what could be the start of the end marker; the rest is payload.
          const keep = partialMarker(this.buffer, PASTE_END);
          this.take(this.buffer.slice(0, this.buffer.length - keep));
          this.buffer = this.buffer.slice(this.buffer.length - keep);
          break;
        }
        this.take(this.buffer.slice(0, end));
        const payload = this.overflow ? '' : pastedText(this.paste);
        this.paste = null;
        this.overflow = false;
        this.buffer = this.buffer.slice(end + PASTE_END.length);
        if (this.mode === 'text') text += payload;
        continue;
      }
      const first = this.buffer[0]!;
      if (first === '\x1b') {
        const length = sequenceLength(this.buffer);
        if (length === 0) break;
        const sequence = this.buffer.slice(0, length);
        if (sequence === PASTE_START) {
          this.paste = '';
          this.buffer = this.buffer.slice(length);
          continue;
        }
        const decoded = decodeSequence(sequence);
        emit(key(this.mode === 'text' ? (TEXT_EDITING_KEYS.has(decoded) ? decoded : 'other') : decoded));
        this.buffer = this.buffer.slice(length);
        continue;
      }
      const character = String.fromCodePoint(this.buffer.codePointAt(0)!);
      let consumed = character.length;
      const code = first.charCodeAt(0);
      if (first === '\r' || first === '\n') {
        if (first === '\r' && this.buffer[1] === '\n') consumed = 2;
        emit(key('enter'));
      } else if (CTRL_KEYS[first] !== undefined) emit(key(CTRL_KEYS[first]!));
      else if (code < 0x20 || (code >= 0x80 && code <= 0x9f)) emit(key('other'));
      else if (this.mode === 'text') text += character;
      else emit(key(LETTERS[first] ?? 'other'));
      this.buffer = this.buffer.slice(consumed);
    }
    if (text !== '') out.push({ kind: 'text', text });
    return out;
  }
  /** Called when the escape timer fires: a held lone ESC is Escape, a partial sequence is dropped as `other`. */
  flush(): readonly Input[] {
    // An abandoned paste waits for its end marker; a held partial marker stays held.
    if (this.abandoned) return [];
    // A paste still open when the timer fires is abandoned: its payload is dropped, never run, up to its end marker.
    if (this.paste !== null) {
      this.paste = null;
      this.overflow = false;
      this.abandoned = true;
      this.buffer = this.buffer.slice(this.buffer.length - partialMarker(this.buffer, PASTE_END));
      return [];
    }
    if (this.buffer === '') return [];
    const held = this.buffer;
    this.buffer = '';
    return [key(held === '\x1b' ? 'escape' : 'other')];
  }
  /**
   * True while a buffered ESC could still start a sequence, or a paste is open: either way the escape timer runs. An
   * abandoned paste needs no timer: only its end marker or Ctrl-C ends it.
   */
  pending(): boolean {
    return !this.abandoned && (this.buffer !== '' || this.paste !== null);
  }
  /**
   * True while a bracketed paste is open or abandoned so the UI can display a non-blocking paste-suppressed status
   * hint (Decision 1).
   */
  isPasteSuppressed(): boolean {
    return this.paste !== null || this.abandoned;
  }
  /** True specifically while an unterminated paste has been abandoned and is waiting for `PASTE_END` or Ctrl-C. */
  isPasteAbandoned(): boolean {
    return this.abandoned;
  }
  /**
   * Clears only a buffered non-paste partial escape/CSI fragment (e.g. when returning from a normal-screen child after
   * `pasteOff`/`pasteOn`). NEVER clears active `paste`, `overflow`, `abandoned`, or a buffered partial `PASTE_END`.
   */
  resetTransient(): void {
    if (this.paste === null && !this.abandoned) this.buffer = '';
  }
  /**
   * Resets non-paste transient escape fragments when returning to the alternate screen after a normal-screen child
   * where `pasteOff`/`pasteOn` occurred. Preserves active and abandoned paste suppression strictly (Decision 1).
   */
  resetAfterChild(): void {
    this.resetTransient();
  }
  /** Payload of the open paste, kept up to `PASTE_LIMIT`; past it the paste only waits for its end. */
  private take(part: string): void {
    if (this.overflow || this.paste === null) return;
    if (this.paste.length + part.length > PASTE_LIMIT) {
      this.overflow = true;
      this.paste = '';
    } else this.paste += part;
  }
}
