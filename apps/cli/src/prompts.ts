/**
 * Zero-dependency interactive CLI prompts (Stage B / M3).
 *
 * Renders clean numbered/arrow-key menus strictly on stderr (never stdout), decodes keys through `KeyDecoder`
 * (preserving Decision 1 bracketed-paste isolation), honors `NO_COLOR` and `--ascii`, and always restores raw mode,
 * bracketed-paste mode, and cursor visibility in `finally`.
 */
import { StringDecoder } from 'node:string_decoder';
import { sanitize } from './console/grid.js';
import type { Input } from './console/keys.js';
import { KeyDecoder } from './console/keys.js';
import { ESCAPES } from './console/terminal.js';
import type { Capabilities } from './render.js';
import { style } from './render.js';

export type Env = Readonly<Record<string, string | undefined>>;

export interface PromptEligibilityInput {
  readonly stdinTTY: boolean;
  readonly stdoutTTY: boolean;
  readonly env: Env;
  readonly json?: boolean | undefined;
}

/**
 * Interactive picker eligibility predicate: returns `true` ONLY when both stdin and stdout are terminals, `CI` is unset
 * or empty, `TERM` is not `dumb`, `IA_NO_CONSOLE` is unset or empty, and `--json` is not enabled.
 */
export function canPromptInteractively(input: PromptEligibilityInput): boolean {
  return (
    input.stdinTTY &&
    input.stdoutTTY &&
    (input.env['CI'] ?? '') === '' &&
    input.env['TERM'] !== 'dumb' &&
    (input.env['IA_NO_CONSOLE'] ?? '') === '' &&
    input.json !== true
  );
}

export interface SelectItem<T> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly badge?: string | undefined;
  readonly disabled?: string | undefined;
}

export type PromptStdin = NodeJS.ReadableStream & {
  readonly isTTY?: boolean | undefined;
  setRawMode?: ((on: boolean) => unknown) | undefined;
};

export interface SelectPromptOptions<T> {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly items: readonly SelectItem<T>[];
  readonly caps: Capabilities;
  readonly env?: Env | undefined;
  readonly stdin?: PromptStdin | undefined;
  readonly write?: ((text: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Escape-sequence flush delay in ms (defaults to 25 ms). */
  readonly escapeTimeoutMs?: number | undefined;
}

const DEFAULT_ESCAPE_TIMEOUT_MS = 25;
const TAB_INDEX: Readonly<Record<string, number>> = {
  'tab-1': 0,
  'tab-2': 1,
  'tab-3': 2,
  'tab-4': 3,
  'tab-5': 4,
  'tab-6': 5,
};

function findEnabledIndex<T>(items: readonly SelectItem<T>[], from: number, step: 1 | -1): number {
  for (let index = from; index >= 0 && index < items.length; index += step) {
    if (items[index]?.disabled === undefined) return index;
  }
  return -1;
}

function firstEnabledIndex<T>(items: readonly SelectItem<T>[]): number {
  const found = findEnabledIndex(items, 0, 1);
  return found === -1 ? 0 : found;
}

function lastEnabledIndex<T>(items: readonly SelectItem<T>[]): number {
  const found = findEnabledIndex(items, items.length - 1, -1);
  return found === -1 ? Math.max(0, items.length - 1) : found;
}

function renderMenu<T>(
  options: SelectPromptOptions<T>,
  selected: number,
  color: boolean,
  pasteAbandoned: boolean,
): readonly string[] {
  const ascii = options.caps.ascii;
  const clean = (text: string): string => sanitize(text, ascii);
  const pointer = ascii ? '>' : '›';
  const separator = ascii ? ' | ' : ' · ';
  const lines: string[] = [style(clean(options.title), 'bold', color)];

  if (options.subtitle !== undefined && options.subtitle !== '') {
    lines.push(style(clean(options.subtitle), 'dim', color));
  }

  options.items.forEach((item, index) => {
    const active = index === selected;
    const number = `${index + 1}.`;
    const prefix = active ? style(`${pointer} ${number}`, 'cyan', color) : `  ${number}`;
    const labelText = clean(item.label);
    const styledLabel =
      item.disabled !== undefined
        ? style(labelText, 'dim', color)
        : active
          ? style(labelText, 'bold', color)
          : labelText;
    const badge =
      item.badge !== undefined && item.badge !== ''
        ? ` ${style(ascii ? `[${clean(item.badge)}]` : `(${clean(item.badge)})`, 'green', color)}`
        : '';
    const suffix =
      item.disabled !== undefined
        ? ` ${style(`[${clean(item.disabled)}]`, 'dim', color)}`
        : item.hint !== undefined && item.hint !== ''
          ? `  ${style(clean(item.hint), 'dim', color)}`
          : '';
    lines.push(`${prefix} ${styledLabel}${badge}${suffix}`);
  });

  const footer = pasteAbandoned
    ? style(
        ascii
          ? 'Paste suppressed - waiting for end or Ctrl-C to cancel'
          : 'Paste suppressed — waiting for end or Ctrl-C to cancel',
        'yellow',
        color,
      )
    : style(
        ascii
          ? `Up/Down or j/k move${separator}Home/End jump${separator}Enter select${separator}Esc/q cancel`
          : `↑/↓ or j/k move${separator}Home/End jump${separator}Enter select${separator}Esc/q cancel`,
        'dim',
        color,
      );
  lines.push(footer);
  return lines;
}

/**
 * Interactive single-choice menu rendered to stderr (never stdout). Returns the chosen item's `value`, or `null` when
 * cancelled via `Esc`, `q`, `Ctrl-C`, EOF, or `AbortSignal`. Always restores raw mode, bracketed paste, and cursor in
 * `finally`.
 */
export async function selectPrompt<T>(options: SelectPromptOptions<T>): Promise<T | null> {
  if (options.items.length === 0 || options.signal?.aborted) return null;

  const stdin: PromptStdin = options.stdin ?? process.stdin;
  const write =
    options.write ??
    ((text: string): void => {
      process.stderr.write(text);
    });
  const color = options.caps.color && options.env?.['NO_COLOR'] === undefined;
  const escapeTimeoutMs = options.escapeTimeoutMs ?? DEFAULT_ESCAPE_TIMEOUT_MS;

  const decoder = new KeyDecoder();
  decoder.mode = 'keys';
  const utf8 = new StringDecoder('utf8');

  let selected = firstEnabledIndex(options.items);
  let renderedLines = 0;
  let rawEnabled = false;
  let cursorHidden = false;
  let pasteEnabled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const paint = (): void => {
    const lines = renderMenu(options, selected, color, decoder.isPasteAbandoned());
    const prefix = renderedLines > 0 ? `\x1b[${renderedLines}A\r\x1b[J` : '';
    const body = lines.map((line) => `${line}\x1b[K`).join('\n') + '\n';
    write(prefix + body);
    renderedLines = lines.length;
  };

  const clearMenu = (): void => {
    if (renderedLines > 0) {
      write(`\x1b[${renderedLines}A\r\x1b[J`);
      renderedLines = 0;
    }
  };

  try {
    if (stdin.isTTY === true && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
      rawEnabled = true;
    }
    write(ESCAPES.hideCursor + ESCAPES.pasteOn);
    cursorHidden = true;
    pasteEnabled = true;
    paint();

    return await new Promise<T | null>((resolvePromise) => {
      let settled = false;

      const finish = (value: T | null): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        stdin.off('data', onData);
        stdin.off('end', onEnd);
        stdin.off('error', onEnd);
        options.signal?.removeEventListener('abort', onAbort);
        resolvePromise(value);
      };

      const applyInputs = (inputs: readonly Input[]): void => {
        let changed = false;
        for (const input of inputs) {
          if (settled) return;
          if (input.kind !== 'key') continue;
          switch (input.key) {
            case 'up':
            case 'page-up': {
              const target =
                input.key === 'page-up'
                  ? firstEnabledIndex(options.items)
                  : findEnabledIndex(options.items, selected - 1, -1);
              if (target !== -1 && target !== selected) {
                selected = target;
                changed = true;
              }
              break;
            }
            case 'down':
            case 'page-down': {
              const target =
                input.key === 'page-down'
                  ? lastEnabledIndex(options.items)
                  : findEnabledIndex(options.items, selected + 1, 1);
              if (target !== -1 && target !== selected) {
                selected = target;
                changed = true;
              }
              break;
            }
            case 'home': {
              const target = firstEnabledIndex(options.items);
              if (target !== selected) {
                selected = target;
                changed = true;
              }
              break;
            }
            case 'end': {
              const target = lastEnabledIndex(options.items);
              if (target !== selected) {
                selected = target;
                changed = true;
              }
              break;
            }
            case 'tab-1':
            case 'tab-2':
            case 'tab-3':
            case 'tab-4':
            case 'tab-5':
            case 'tab-6': {
              const target = TAB_INDEX[input.key]!;
              if (
                target < options.items.length &&
                options.items[target]?.disabled === undefined &&
                target !== selected
              ) {
                selected = target;
                changed = true;
              }
              break;
            }
            case 'enter': {
              const item = options.items[selected];
              if (item !== undefined && item.disabled === undefined) {
                finish(item.value);
                return;
              }
              break;
            }
            case 'escape':
            case 'quit':
            case 'interrupt': {
              finish(null);
              return;
            }
            default:
              break;
          }
        }
        if (!settled && changed) paint();
      };

      const onData = (chunk: string | Buffer): void => {
        if (settled) return;
        clearTimer();
        const wasAbandoned = decoder.isPasteAbandoned();
        const text = typeof chunk === 'string' ? chunk : utf8.write(chunk);
        applyInputs(decoder.push(text));
        if (settled) return;
        if (decoder.isPasteAbandoned() !== wasAbandoned) paint();
        if (decoder.pending()) {
          timer = setTimeout(() => {
            timer = null;
            if (settled) return;
            const before = decoder.isPasteAbandoned();
            applyInputs(decoder.flush());
            if (!settled && decoder.isPasteAbandoned() !== before) paint();
          }, escapeTimeoutMs);
        }
      };

      const onEnd = (): void => {
        finish(null);
      };

      const onAbort = (): void => {
        finish(null);
      };

      stdin.on('data', onData);
      stdin.once('end', onEnd);
      stdin.once('error', onEnd);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      stdin.resume();
    });
  } finally {
    clearTimer();
    try {
      stdin.pause();
    } catch {
      // Ignore stream pause errors during teardown.
    }
    if (rawEnabled && typeof stdin.setRawMode === 'function') {
      try {
        stdin.setRawMode(false);
      } catch {
        // Best-effort raw mode restoration.
      }
    }
    try {
      clearMenu();
      const restore = (pasteEnabled ? ESCAPES.pasteOff : '') + (cursorHidden ? ESCAPES.showCursor : '');
      if (restore !== '') write(restore);
    } catch {
      // Best-effort cursor/paste restoration.
    }
  }
}
