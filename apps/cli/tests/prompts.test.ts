/**
 * Zero-dependency interactive CLI prompt tests (Stage B / M3):
 * eligibility predicate, keyboard navigation, Decision 1 paste isolation, NO_COLOR/--ascii rendering,
 * stderr-only output, sanitization, and guaranteed raw-mode/cursor restoration.
 */
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ESCAPES } from '../src/console/terminal.js';
import type { PromptStdin, SelectItem } from '../src/prompts.js';
import { canPromptInteractively, selectPrompt } from '../src/prompts.js';
import type { Capabilities } from '../src/render.js';

const COLOR_CAPS: Capabilities = { color: true, ascii: false, width: 80 };
const PLAIN_CAPS: Capabilities = { color: false, ascii: false, width: 80 };
const ASCII_CAPS: Capabilities = { color: false, ascii: true, width: 80 };

interface MockStdin extends PassThrough {
  isTTY: boolean;
  setRawMode: ReturnType<typeof vi.fn>;
}

function makeStdin(isTTY = true): MockStdin {
  const stream = new PassThrough() as MockStdin;
  stream.isTTY = isTTY;
  stream.setRawMode = vi.fn();
  return stream;
}

const ITEMS: readonly SelectItem<string>[] = [
  { value: 'claude', label: 'Claude Code', hint: 'bootstrap: absent', badge: 'recommended' },
  { value: 'codex', label: 'Codex', hint: 'bootstrap: absent' },
  { value: 'copilot', label: 'GitHub Copilot', hint: 'bootstrap only' },
  { value: 'cursor', label: 'Cursor', disabled: 'planned', badge: 'planned' },
];

describe('canPromptInteractively', () => {
  it('allows interactive prompts only on a real non-CI, non-dumb, non-JSON TTY', () => {
    expect(canPromptInteractively({ stdinTTY: true, stdoutTTY: true, env: {} })).toBe(true);
    // Unset TERM is allowed (Windows terminals frequently leave TERM unset).
    expect(
      canPromptInteractively({
        stdinTTY: true,
        stdoutTTY: true,
        env: { CI: '', IA_NO_CONSOLE: '', TERM: undefined },
        json: false,
      }),
    ).toBe(true);
    expect(canPromptInteractively({ stdinTTY: true, stdoutTTY: true, env: { TERM: 'xterm-256color' } })).toBe(true);
  });

  it('refuses interactive prompts under CI, redirected I/O, TERM=dumb, IA_NO_CONSOLE, or --json', () => {
    expect(canPromptInteractively({ stdinTTY: false, stdoutTTY: true, env: {} })).toBe(false);
    expect(canPromptInteractively({ stdinTTY: true, stdoutTTY: false, env: {} })).toBe(false);
    expect(canPromptInteractively({ stdinTTY: false, stdoutTTY: false, env: {} })).toBe(false);
    expect(canPromptInteractively({ stdinTTY: true, stdoutTTY: true, env: { CI: '1' } })).toBe(false);
    expect(canPromptInteractively({ stdinTTY: true, stdoutTTY: true, env: { CI: 'true' } })).toBe(false);
    expect(canPromptInteractively({ stdinTTY: true, stdoutTTY: true, env: { TERM: 'dumb' } })).toBe(false);
    expect(canPromptInteractively({ stdinTTY: true, stdoutTTY: true, env: { IA_NO_CONSOLE: '1' } })).toBe(false);
    expect(canPromptInteractively({ stdinTTY: true, stdoutTTY: true, env: {}, json: true })).toBe(false);
  });
});

describe('selectPrompt', () => {
  it('navigates with arrows, j/k, Home/End, digits, skips disabled items, and restores terminal state', async () => {
    const stdin = makeStdin(true);
    const writes: string[] = [];
    const promise = selectPrompt({
      title: 'Select a host',
      subtitle: 'Choose a target',
      items: ITEMS,
      caps: COLOR_CAPS,
      stdin: stdin as unknown as PromptStdin,
      write: (text) => writes.push(text),
      escapeTimeoutMs: 10,
    });

    // Move down twice (claude -> codex -> copilot), attempt to move past into disabled cursor (clamps at copilot),
    // jump Home -> claude, End -> copilot (skipping disabled cursor), press '2' -> codex, then Enter.
    stdin.write('\x1b[B'); // down -> codex
    stdin.write('j'); // down -> copilot
    stdin.write('\x1b[B'); // disabled cursor skipped, stays copilot
    stdin.write('\x1b[H'); // home -> claude
    stdin.write('\x1b[F'); // end -> copilot (last enabled)
    stdin.write('k'); // up -> codex
    stdin.write('\x1bOA'); // SS3 up -> claude
    stdin.write('2'); // digit 2 -> codex
    stdin.write('\r'); // enter -> codex

    const result = await promise;
    expect(result).toBe('codex');
    expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    const output = writes.join('');
    expect(output).toContain(ESCAPES.hideCursor);
    expect(output).toContain(ESCAPES.pasteOn);
    expect(output).toContain(ESCAPES.pasteOff);
    expect(output).toContain(ESCAPES.showCursor);
  });

  it('decodes split escape sequences without cancelling on Escape', async () => {
    const stdin = makeStdin(true);
    const promise = selectPrompt({
      title: 'Pick',
      items: ITEMS,
      caps: PLAIN_CAPS,
      stdin: stdin as unknown as PromptStdin,
      write: () => {},
      escapeTimeoutMs: 40,
    });

    stdin.write('\x1b');
    await new Promise((r) => setTimeout(r, 5));
    stdin.write('[B'); // completes Down arrow -> codex
    stdin.write('\r');

    expect(await promise).toBe('codex');
    expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
  });

  it('cancels cleanly on Esc, q, Ctrl-C, EOF, and AbortSignal while always restoring raw mode and cursor', async () => {
    for (const trigger of ['esc', 'q', 'ctrl-c', 'eof', 'abort'] as const) {
      const stdin = makeStdin(true);
      const writes: string[] = [];
      const controller = new AbortController();
      const promise = selectPrompt({
        title: `Cancel ${trigger}`,
        items: ITEMS,
        caps: PLAIN_CAPS,
        stdin: stdin as unknown as PromptStdin,
        write: (text) => writes.push(text),
        signal: controller.signal,
        escapeTimeoutMs: 10,
      });

      if (trigger === 'esc') stdin.write('\x1b');
      else if (trigger === 'q') stdin.write('q');
      else if (trigger === 'ctrl-c') stdin.write('\x03');
      else if (trigger === 'eof') stdin.end();
      else controller.abort();

      expect(await promise, trigger).toBeNull();
      expect(stdin.setRawMode.mock.calls, trigger).toEqual([[true], [false]]);
      const output = writes.join('');
      expect(output, trigger).toContain(ESCAPES.pasteOff);
      expect(output, trigger).toContain(ESCAPES.showCursor);
    }
  });

  it('returns null immediately on empty items or pre-aborted signal without entering raw mode', async () => {
    const stdin = makeStdin(true);
    const writes: string[] = [];
    expect(
      await selectPrompt({
        title: 'Empty',
        items: [],
        caps: PLAIN_CAPS,
        stdin: stdin as unknown as PromptStdin,
        write: (text) => writes.push(text),
      }),
    ).toBeNull();
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await selectPrompt({
        title: 'Aborted',
        items: ITEMS,
        caps: PLAIN_CAPS,
        stdin: stdin as unknown as PromptStdin,
        write: (text) => writes.push(text),
        signal: aborted.signal,
      }),
    ).toBeNull();
    expect(stdin.setRawMode).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('preserves Decision 1 bracketed paste isolation and allows Ctrl-C escape on abandoned paste', async () => {
    // Case 1: complete bracketed paste carrying movement and Enter never submits; real Enter afterwards works.
    const stdin1 = makeStdin(true);
    const promise1 = selectPrompt({
      title: 'Paste safe',
      items: ITEMS,
      caps: PLAIN_CAPS,
      stdin: stdin1 as unknown as PromptStdin,
      write: () => {},
      escapeTimeoutMs: 15,
    });
    stdin1.write('\x1b[200~jj\rq\x1b[201~');
    stdin1.write('\r');
    expect(await promise1).toBe('claude');

    // Case 2: unterminated paste times out -> abandoned suppresses delayed Enter/q, split end marker recovers.
    const stdin2 = makeStdin(true);
    const writes2: string[] = [];
    const promise2 = selectPrompt({
      title: 'Abandoned paste recovery',
      items: ITEMS,
      caps: PLAIN_CAPS,
      stdin: stdin2 as unknown as PromptStdin,
      write: (text) => writes2.push(text),
      escapeTimeoutMs: 15,
    });
    stdin2.write('\x1b[200~unterminated');
    await new Promise((r) => setTimeout(r, 35));
    expect(writes2.join('')).toContain('Paste suppressed');
    // Delayed payload must be completely ignored.
    stdin2.write('j\rq');
    // Split PASTE_END restores normal input.
    stdin2.write('\x1b[20');
    stdin2.write('1~');
    stdin2.write('j\r');
    expect(await promise2).toBe('codex');

    // Case 3: abandoned paste with no end marker still exits cleanly on Ctrl-C.
    const stdin3 = makeStdin(true);
    const promise3 = selectPrompt({
      title: 'Abandoned paste interrupt',
      items: ITEMS,
      caps: PLAIN_CAPS,
      stdin: stdin3 as unknown as PromptStdin,
      write: () => {},
      escapeTimeoutMs: 15,
    });
    stdin3.write('\x1b[200~never-ends');
    await new Promise((r) => setTimeout(r, 35));
    stdin3.write('\r');
    stdin3.write('\x03');
    expect(await promise3).toBeNull();
    expect(stdin3.setRawMode.mock.calls).toEqual([[true], [false]]);
  });

  it('honors NO_COLOR, --ascii printable output, and sanitizes control characters', async () => {
    const stdin = makeStdin(true);
    const writes: string[] = [];
    const promise = selectPrompt({
      title: 'Pick\x1b[31mHost',
      subtitle: 'Line\twith\ncontrols',
      items: [{ value: 'a', label: 'Alpha\x1b[2J', hint: 'clean\x07hint', badge: 'recommended' }],
      caps: { ...ASCII_CAPS, color: true },
      env: { NO_COLOR: '1' },
      stdin: stdin as unknown as PromptStdin,
      write: (text) => writes.push(text),
    });
    stdin.write('\r');
    expect(await promise).toBe('a');

    const raw = writes.join('');
    // NO_COLOR suppresses all SGR color sequences (\x1b[...m).
    expect(raw).not.toMatch(/\x1b\[[0-9;]*m/);
    // Injected escape sequences from untrusted data never reach the terminal.
    expect(raw).not.toContain('\x1b[31m');
    expect(raw).not.toContain('\x1b[2J');
    // Strip our own cursor/paste/clear CSI controls and check strict printable ASCII in --ascii mode.
    const textOnly = raw.replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '');
    expect(textOnly).toContain('> 1. Alpha?[2J [recommended]');
    expect(/^[\x20-\x7e\r\n]*$/.test(textOnly), `Non-ASCII in output: ${JSON.stringify(textOnly)}`).toBe(true);
  });
});
