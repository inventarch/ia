/**
 * InventArch Instrument theme and color-tier SGR encoder for the console renderer.
 * Designed around InventArch's jade-teal & slate identity on a transparent terminal background so both dark and light
 * terminals stay legible, with graceful degradation across truecolor, 256-color, 16-color, NO_COLOR and ASCII modes.
 * Zero runtime dependencies; no function reads process.env directly.
 */

export type ColorTier = 'none' | '16' | '256' | 'truecolor';

export interface CellStyle {
  readonly fg?: string | undefined;
  readonly bg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly inverse?: boolean | undefined;
}

export const SGR_RESET = '\x1b[0m';

/**
 * Resolves the active color tier from an explicit environment map and whether color output is enabled.
 * Returns `'none'` when color is disabled or `NO_COLOR` is defined, `'truecolor'` when `COLORTERM` advertises
 * truecolor/24bit or `WT_SESSION` is set, `'256'` when `TERM` includes `256color`, and `'16'` otherwise.
 */
export function detectColorTier(env: Readonly<Record<string, string | undefined>>, colorEnabled: boolean): ColorTier {
  if (!colorEnabled || env['NO_COLOR'] !== undefined) return 'none';
  const colorterm = env['COLORTERM'] ?? '';
  if (/(?:truecolor|24bit)/i.test(colorterm) || Boolean(env['WT_SESSION'])) return 'truecolor';
  const term = env['TERM'] ?? '';
  if (/256color/i.test(term)) return '256';
  return '16';
}

interface Ansi16Entry {
  readonly index: number;
  readonly fg: number;
  readonly bg: number;
  readonly rgb: readonly [number, number, number];
}

const ANSI_16: readonly Ansi16Entry[] = [
  { index: 0, fg: 30, bg: 40, rgb: [0, 0, 0] },
  { index: 1, fg: 31, bg: 41, rgb: [205, 49, 49] },
  { index: 2, fg: 32, bg: 42, rgb: [13, 188, 121] },
  { index: 3, fg: 33, bg: 43, rgb: [229, 229, 16] },
  { index: 4, fg: 34, bg: 44, rgb: [36, 114, 200] },
  { index: 5, fg: 35, bg: 45, rgb: [188, 63, 188] },
  { index: 6, fg: 36, bg: 46, rgb: [17, 168, 205] },
  { index: 7, fg: 37, bg: 47, rgb: [229, 229, 229] },
  { index: 8, fg: 90, bg: 100, rgb: [102, 102, 102] },
  { index: 9, fg: 91, bg: 101, rgb: [241, 76, 76] },
  { index: 10, fg: 92, bg: 102, rgb: [35, 209, 139] },
  { index: 11, fg: 93, bg: 103, rgb: [245, 245, 67] },
  { index: 12, fg: 94, bg: 104, rgb: [59, 142, 234] },
  { index: 13, fg: 95, bg: 105, rgb: [214, 112, 214] },
  { index: 14, fg: 96, bg: 106, rgb: [41, 184, 219] },
  { index: 15, fg: 97, bg: 107, rgb: [255, 255, 255] },
];

const NAMED_ANSI: Readonly<Record<string, Ansi16Entry>> = {
  black: ANSI_16[0]!,
  red: ANSI_16[1]!,
  green: ANSI_16[2]!,
  yellow: ANSI_16[3]!,
  blue: ANSI_16[4]!,
  magenta: ANSI_16[5]!,
  cyan: ANSI_16[6]!,
  white: ANSI_16[7]!,
  gray: ANSI_16[8]!,
  brightBlack: ANSI_16[8]!,
  brightRed: ANSI_16[9]!,
  brightGreen: ANSI_16[10]!,
  brightYellow: ANSI_16[11]!,
  brightBlue: ANSI_16[12]!,
  brightMagenta: ANSI_16[13]!,
  brightCyan: ANSI_16[14]!,
  brightWhite: ANSI_16[15]!,
};

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function parseHex(value: string): readonly [number, number, number] | null {
  if (!value.startsWith('#')) return null;
  const hex = value.slice(1);
  if (hex.length === 3 && /^[0-9a-f]{3}$/i.test(hex)) {
    return [
      Number.parseInt(hex[0]! + hex[0]!, 16),
      Number.parseInt(hex[1]! + hex[1]!, 16),
      Number.parseInt(hex[2]! + hex[2]!, 16),
    ];
  }
  if (hex.length === 6 && /^[0-9a-f]{6}$/i.test(hex)) {
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
    ];
  }
  return null;
}

function nearestCubeLevel(channel: number): number {
  let bestIndex = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < CUBE_LEVELS.length; i += 1) {
    const dist = Math.abs(channel - CUBE_LEVELS[i]!);
    if (dist < bestDist) {
      bestDist = dist;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/** Quantizes an sRGB triple to its nearest xterm-256 palette index (6x6x6 cube or 24-step grayscale ramp). */
export function rgbTo256(r: number, g: number, b: number): number {
  const ri = nearestCubeLevel(r);
  const gi = nearestCubeLevel(g);
  const bi = nearestCubeLevel(b);
  const cr = CUBE_LEVELS[ri]!;
  const cg = CUBE_LEVELS[gi]!;
  const cb = CUBE_LEVELS[bi]!;
  const cubeDist = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
  const cubeIndex = 16 + 36 * ri + 6 * gi + bi;

  const avg = (r + g + b) / 3;
  const grayStep = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)));
  const gv = 8 + 10 * grayStep;
  const grayDist = (r - gv) ** 2 + (g - gv) ** 2 + (b - gv) ** 2;
  const grayIndex = 232 + grayStep;

  return grayDist < cubeDist ? grayIndex : cubeIndex;
}

/** Quantizes an sRGB triple to the nearest standard 16-color ANSI SGR parameter. */
export function rgbToAnsi16(r: number, g: number, b: number, background: boolean): number {
  let best = ANSI_16[0]!;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const entry of ANSI_16) {
    const [er, eg, eb] = entry.rgb;
    const dist = (r - er) ** 2 + (g - eg) ** 2 + (b - eb) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = entry;
    }
  }
  return background ? best.bg : best.fg;
}

function colorCodeFor(color: string, tier: Exclude<ColorTier, 'none'>, background: boolean): string | null {
  const named = NAMED_ANSI[color];
  if (named !== undefined) {
    if (tier === '256') return `${background ? 48 : 38};5;${named.index}`;
    return String(background ? named.bg : named.fg);
  }
  const rgb = parseHex(color);
  if (rgb === null) return null;
  const [r, g, b] = rgb;
  if (tier === 'truecolor') return `${background ? 48 : 38};2;${r};${g};${b}`;
  if (tier === '256') return `${background ? 48 : 38};5;${rgbTo256(r, g, b)}`;
  return String(rgbToAnsi16(r, g, b, background));
}

/** Returns true when `style` carries at least one active attribute or color token. */
export function hasCellStyle(style: CellStyle | null | undefined): boolean {
  if (style === null || style === undefined) return false;
  return Boolean(style.fg || style.bg || style.bold || style.dim || style.italic || style.underline || style.inverse);
}

/**
 * Generates the exact SGR opening escape sequence for a `CellStyle` at the given `ColorTier`.
 * Returns `''` when `tier === 'none'` or no style attributes are active.
 */
export function sgrFor(style: CellStyle | null | undefined, tier: ColorTier): string {
  if (tier === 'none' || style === null || style === undefined) return '';
  const codes: string[] = [];
  if (style.bold) codes.push('1');
  if (style.dim) codes.push('2');
  if (style.italic) codes.push('3');
  if (style.underline) codes.push('4');
  if (style.inverse) codes.push('7');
  if (style.fg !== undefined) {
    const code = colorCodeFor(style.fg, tier, false);
    if (code !== null) codes.push(code);
  }
  if (style.bg !== undefined) {
    const code = colorCodeFor(style.bg, tier, true);
    if (code !== null) codes.push(code);
  }
  return codes.length === 0 ? '' : `\x1b[${codes.join(';')}m`;
}

/** Raw InventArch Instrument palette tokens (transparent canvas background). */
export const PALETTE = {
  /** Primary InventArch jade-teal accent. */
  jade: '#5bb598',
  /** Bright teal highlight for active focus chrome and key accents. */
  teal: '#2dd4bf',
  /** Deep jade for headers, pills and emphasized badges. */
  deepJade: '#086d59',
  /** Subtle jade-tinted selection surface paired with crisp foreground text. */
  selectionBg: '#13322c',
  /** Calm slate for unfocused borders and muted metadata across dark and light terminals. */
  slate: '#64748b',
  /** Secondary slate for subtle captions. */
  slateMuted: '#94a3b8',
  /** Crisp light ink used over deep jade and semantic badge fills. */
  onAccent: '#f0fdf9',
  /** Dark ink used over bright amber badge fills. */
  onWarn: '#1c1917',
  /** Semantic emerald, amber, coral and slate status colors. */
  ok: '#10b981',
  okBg: '#065f46',
  warn: '#f59e0b',
  fail: '#f43f5e',
  failBg: '#be123c',
  info: '#5bb598',
  unknown: '#64748b',
  unknownBg: '#334155',
  /** Transparent terminal canvas background so dark and light terminals both work cleanly. */
  canvasBg: undefined,
} as const;

export interface Theme {
  readonly brand: CellStyle;
  readonly accent: CellStyle;
  readonly deepAccent: CellStyle;
  readonly heading: CellStyle;
  readonly text: CellStyle;
  readonly muted: CellStyle;
  readonly border: CellStyle;
  readonly borderFocused: CellStyle;
  readonly selection: CellStyle;
  readonly selectionInactive: CellStyle;
  readonly headerBar: CellStyle;
  readonly headerMeta: CellStyle;
  readonly keyHintKey: CellStyle;
  readonly keyHintLabel: CellStyle;
  readonly status: {
    readonly ok: CellStyle;
    readonly warn: CellStyle;
    readonly fail: CellStyle;
    readonly info: CellStyle;
    readonly unknown: CellStyle;
    readonly setup: CellStyle;
    readonly unreported: CellStyle;
  };
  readonly badge: {
    readonly ok: CellStyle;
    readonly warn: CellStyle;
    readonly fail: CellStyle;
    readonly info: CellStyle;
    readonly unknown: CellStyle;
    readonly refreshing: CellStyle;
  };
  readonly scrollbar: {
    readonly track: CellStyle;
    readonly thumb: CellStyle;
    readonly thumbFocused: CellStyle;
  };
  readonly prompt: {
    readonly label: CellStyle;
    readonly value: CellStyle;
    readonly cursor: CellStyle;
    readonly error: CellStyle;
    readonly hint: CellStyle;
    readonly pasteSuppressed: CellStyle;
  };
}

/** Default InventArch Instrument theme on a transparent canvas background. */
export const THEME: Theme = {
  brand: { fg: PALETTE.jade, bold: true },
  accent: { fg: PALETTE.teal },
  deepAccent: { fg: PALETTE.onAccent, bg: PALETTE.deepJade, bold: true },
  heading: { fg: PALETTE.jade, bold: true },
  text: {},
  muted: { fg: PALETTE.slate, dim: true },
  border: { fg: PALETTE.slate },
  borderFocused: { fg: PALETTE.teal, bold: true },
  selection: { fg: PALETTE.teal, bg: PALETTE.selectionBg, bold: true },
  selectionInactive: { fg: PALETTE.jade, dim: true },
  headerBar: { fg: PALETTE.onAccent, bg: PALETTE.deepJade, bold: true },
  headerMeta: { fg: PALETTE.slateMuted },
  keyHintKey: { fg: PALETTE.teal, bold: true },
  keyHintLabel: { fg: PALETTE.slate },
  status: {
    ok: { fg: PALETTE.ok },
    warn: { fg: PALETTE.warn },
    fail: { fg: PALETTE.fail },
    info: { fg: PALETTE.info },
    unknown: { fg: PALETTE.unknown },
    setup: { fg: PALETTE.jade },
    unreported: { fg: PALETTE.slate, dim: true },
  },
  badge: {
    ok: { fg: PALETTE.onAccent, bg: PALETTE.okBg, bold: true },
    warn: { fg: PALETTE.onWarn, bg: PALETTE.warn, bold: true },
    fail: { fg: PALETTE.onAccent, bg: PALETTE.failBg, bold: true },
    info: { fg: PALETTE.onAccent, bg: PALETTE.deepJade, bold: true },
    unknown: { fg: PALETTE.onAccent, bg: PALETTE.unknownBg, bold: true },
    refreshing: { fg: PALETTE.teal, bg: PALETTE.selectionBg, italic: true },
  },
  scrollbar: {
    track: { fg: PALETTE.slate, dim: true },
    thumb: { fg: PALETTE.slate },
    thumbFocused: { fg: PALETTE.teal, bold: true },
  },
  prompt: {
    label: { fg: PALETTE.jade, bold: true },
    value: { bold: true },
    cursor: { fg: PALETTE.onAccent, bg: PALETTE.deepJade, inverse: true },
    error: { fg: PALETTE.fail, bold: true },
    hint: { fg: PALETTE.slate, dim: true },
    pasteSuppressed: { fg: PALETTE.onWarn, bg: PALETTE.warn, bold: true },
  },
};

export interface BorderChars {
  readonly topLeft: string;
  readonly topRight: string;
  readonly bottomLeft: string;
  readonly bottomRight: string;
  readonly horizontal: string;
  readonly vertical: string;
}

export const BORDERS = {
  rounded: { topLeft: '╭', topRight: '╮', bottomLeft: '╰', bottomRight: '╯', horizontal: '─', vertical: '│' },
  single: { topLeft: '┌', topRight: '┐', bottomLeft: '└', bottomRight: '┘', horizontal: '─', vertical: '│' },
  heavy: { topLeft: '┏', topRight: '┓', bottomLeft: '┗', bottomRight: '┛', horizontal: '━', vertical: '┃' },
  double: { topLeft: '╔', topRight: '╗', bottomLeft: '╚', bottomRight: '╝', horizontal: '═', vertical: '║' },
  ascii: { topLeft: '+', topRight: '+', bottomLeft: '+', bottomRight: '+', horizontal: '-', vertical: '|' },
  asciiFocused: { topLeft: '+', topRight: '+', bottomLeft: '+', bottomRight: '+', horizontal: '=', vertical: '|' },
} as const satisfies Record<string, BorderChars>;

export interface PaneFocusChrome {
  readonly border: BorderChars;
  readonly borderStyle: CellStyle;
  readonly titleStyle: CellStyle;
  /** Non-color marker placed beside the header title (`◆` / `*` when active). */
  readonly marker: string;
  /** Explicit non-color active tag (`[ACTIVE]` when focused, empty when unfocused). */
  readonly tag: string;
  readonly tagStyle: CellStyle;
}

export interface FocusChrome {
  readonly unicode: {
    readonly focused: PaneFocusChrome;
    readonly unfocused: PaneFocusChrome;
  };
  readonly ascii: {
    readonly focused: PaneFocusChrome;
    readonly unfocused: PaneFocusChrome;
  };
}

/**
 * Pane focus chrome tokens that distinguish active vs unfocused panes BOTH with color (teal bold vs calm slate)
 * AND without color (heavy/double frame + filled marker + `[ACTIVE]` tag vs thin rounded/single frame).
 */
export const FOCUS_CHROME: FocusChrome = {
  unicode: {
    focused: {
      border: BORDERS.heavy,
      borderStyle: THEME.borderFocused,
      titleStyle: THEME.brand,
      marker: '◆',
      tag: '[ACTIVE]',
      tagStyle: THEME.borderFocused,
    },
    unfocused: {
      border: BORDERS.rounded,
      borderStyle: THEME.border,
      titleStyle: THEME.muted,
      marker: '',
      tag: '',
      tagStyle: THEME.muted,
    },
  },
  ascii: {
    focused: {
      border: BORDERS.asciiFocused,
      borderStyle: THEME.borderFocused,
      titleStyle: THEME.brand,
      marker: '*',
      tag: '[ACTIVE]',
      tagStyle: THEME.borderFocused,
    },
    unfocused: {
      border: BORDERS.ascii,
      borderStyle: THEME.border,
      titleStyle: THEME.muted,
      marker: '',
      tag: '',
      tagStyle: THEME.muted,
    },
  },
};

/** Picks the appropriate `PaneFocusChrome` for focus state and ASCII/Unicode capability. */
export function focusChromeFor(focused: boolean, ascii = false): PaneFocusChrome {
  const family = ascii ? FOCUS_CHROME.ascii : FOCUS_CHROME.unicode;
  return focused ? family.focused : family.unfocused;
}

/** Spinner frame sets: Unicode braille dots plus pure-ASCII fallback. */
export const SPINNER_FRAMES = {
  unicode: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const,
  ascii: ['|', '/', '-', '\\'] as const,
} as const;

/** Selects one spinner glyph for an arbitrary integer tick. */
export function spinnerFrame(tick: number, ascii = false): string {
  const frames = ascii ? SPINNER_FRAMES.ascii : SPINNER_FRAMES.unicode;
  const index = ((Math.trunc(tick) % frames.length) + frames.length) % frames.length;
  return frames[index]!;
}
