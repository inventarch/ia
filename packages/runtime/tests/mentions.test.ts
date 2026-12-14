import { KINDS } from '@inventarch/language';
import { expect, it } from 'vitest';
import { Door } from '../src/index.js';
import { MENTION_LIMIT, REQUEST_TEXT_LIMIT, mentions, subjectMention } from '../src/mentions.js';
import { methodId, workspace } from './workspace.js';

/**
 * The mention scan as 3.12.1 shipped it: each pattern's matches in order, a match kept unless it overlaps one already
 * kept, then sorted by position. It is the reference the bounded scan must agree with on every input it accepts.
 */
function reference(text: string): readonly string[] {
  const found: { start: number; end: number; address: string }[] = [];
  const patterns = [
    /@[a-z][a-z0-9-]*\s+(?:"(?:\\.|[^"\\])*"|[a-z0-9][a-z0-9_-]*)(?:#[a-z0-9/-]+)?/gi,
    new RegExp(`\\b[a-z0-9-]+/(?:${KINDS.join('|')})/[a-z0-9-]+/[a-z0-9-]+(?:#[a-z0-9/-]+)?`, 'gi'),
    new RegExp(`(?<![a-z0-9/-])(?:${KINDS.join('|')})/[a-z0-9-]+(?:#[a-z0-9/-]+)?(?![a-z0-9/-])`, 'gi'),
  ];
  for (const pattern of patterns)
    for (const match of text.matchAll(pattern)) {
      const start = match.index,
        end = start + match[0].length;
      if (!found.some((item) => start < item.end && end > item.start))
        found.push({ start, end, address: subjectMention(match[0]).address });
    }
  return found.sort((a, b) => a.start - b.start).map((item) => item.address);
}
const addresses = (text: string): readonly string[] => mentions(text).map((mention) => mention.address);
const refusal = (run: () => unknown): { readonly code?: string; readonly message?: string } => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('no refusal');
};
/** A small deterministic generator, so a failing input can be replayed from its seed. */
function* random(seed: number): Generator<number> {
  let state = seed >>> 0;
  for (;;) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    yield state / 2 ** 32;
  }
}

it('finds the same mentions in the same order as the 3.12.1 scan, overlaps included', () => {
  const [kind, other] = KINDS;
  const tricky = [
    '',
    `@playbook mentioned, governance-system/${kind}/procedure/x#act/Decision and ${kind}/x`,
    `@agent "a \\" quoted" name ${other}/y#frag/more ${kind}/z`,
    `x-y/${kind}/a/b/${kind}/c/d ${kind}/e/f`,
    `_a/${kind}/b/c -a/${kind}/b/c a_-b/${kind}/c/d`,
    `@word ${kind}/n/ ${kind}/n# ${kind}/n#x# ${kind.toUpperCase()}/N SYS/${kind.toUpperCase()}/W/N`,
    `@a b@c d @e "f" @g#h @i j#k/l-m/${kind}/n`,
    `a-b-c/${kind}/x/y#z/${kind}/q/r ${kind}/x/y/z`,
    `${kind}/a/${kind}/b ${kind}/a#b/c/${kind}/d/e`,
  ];
  for (const text of tricky) expect(addresses(text), text).toEqual(reference(text));
  // Random texts over the characters the patterns turn on, with kind words and sigils among them.
  // Non-ASCII letters included: é, the long s and the Kelvin sign, which case-insensitive ASCII classes must not admit.
  const pieces = [
    'a',
    'B',
    '7',
    '-',
    '_',
    '/',
    '#',
    ' ',
    '"',
    '\\',
    '@',
    '.',
    'é',
    'ſ',
    '\u212a',
    kind!,
    other!,
    'x-y',
    '\n',
  ];
  const next = random(394);
  for (let round = 0; round < 3000; round++) {
    let text = '';
    const length = 1 + Math.floor(next.next().value * 40);
    for (let i = 0; i < length; i++) text += pieces[Math.floor(next.next().value * pieces.length)];
    expect(addresses(text), JSON.stringify({ round, text })).toEqual(reference(text));
  }
});

it('scans a text at the request limit in linear time, however it is built', () => {
  const [kind] = KINDS;
  const fill = (unit: string, tail = '') =>
    unit.repeat(Math.floor((REQUEST_TEXT_LIMIT - tail.length) / unit.length)) + tail;
  const texts = {
    // A long word run with no slash, and one that ends in a slash without a kind after it: each start used to rescan
    // the whole run.
    'hyphen run': fill('a-'),
    'hyphen run, then a slash': fill('a-', 'a/'),
    'hyphen run, then a wrong kind': fill('a-', 'a/zzz/b/c'),
    'slashes without kinds': fill('ab/'),
    'unterminated quote': '@a "' + 'x'.repeat(REQUEST_TEXT_LIMIT - 4),
    // Kind words chained by slashes read as identities, more of them than the limit admits: refused, as fast.
    'chained kind words': fill(`${kind}/`),
    // Exactly the limit's mentions, each followed by a word run with no slash.
    'mentions between word runs': Array.from({ length: MENTION_LIMIT }, (_, i) => `${kind}/n${i} ${'a-'.repeat(20)}`)
      .join(' ')
      .slice(0, REQUEST_TEXT_LIMIT),
  };
  for (const [name, text] of Object.entries(texts)) {
    expect(text.length, name).toBeLessThanOrEqual(REQUEST_TEXT_LIMIT);
    const started = performance.now();
    try {
      mentions(text);
    } catch (error) {
      expect(error, name).toMatchObject({ code: 'IA-RUNTIME-REQUEST-INVALID' });
    }
    // 3.12.1 took about 8 s for the first two on an Apple M-series machine; a linear scan takes milliseconds.
    expect(performance.now() - started, name).toBeLessThan(1000);
  }
  expect(mentions(texts['mentions between word runs'])).toHaveLength(MENTION_LIMIT);
});

it('admits exactly the mention limit and refuses one more, dense or overlapping', () => {
  const [kind] = KINDS;
  const names = (count: number) => Array.from({ length: count }, (_, i) => `${kind}/n${i}`).join(' ');
  expect(mentions(names(MENTION_LIMIT))).toHaveLength(MENTION_LIMIT);
  const over = refusal(() => mentions(names(MENTION_LIMIT + 1)));
  expect(over).toMatchObject({ code: 'IA-RUNTIME-REQUEST-INVALID' });
  expect(over.message).toContain(`at most ${MENTION_LIMIT}`);
  // Overlapping matches count once: each sigil also holds a kind/name the later pattern no longer keeps.
  const overlapping = Array.from({ length: MENTION_LIMIT }, (_, i) => `@x ${kind}/n${i}`).join(' ');
  expect(mentions(overlapping)).toHaveLength(MENTION_LIMIT);
});

it('refuses context and select over the text or mention limit with a clear refusal, and serves the next request', () => {
  const root = workspace();
  const door = new Door(root, { cache: false });
  try {
    // The machine protocol's own select example, which chooses the sample procedure.
    const coordinate = { phase: 'act', primitive: 'Decision', category: 'process' };
    const ask = (operation: 'context' | 'select', text: string) =>
      door.request({
        operation,
        params: { text, coordinate, ...(operation === 'select' ? { candidates: [methodId] } : {}) },
      });
    const [kind] = KINDS;
    const tooMany = Array.from({ length: MENTION_LIMIT + 1 }, (_, i) => `${kind}/n${i}`).join(' ');
    for (const operation of ['context', 'select'] as const) {
      const long = ask(operation, 'x'.repeat(REQUEST_TEXT_LIMIT + 1));
      expect(long).toMatchObject({ ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' });
      expect((long as { message: string }).message).toContain(`at most ${REQUEST_TEXT_LIMIT}`);
      expect(ask(operation, tooMany)).toMatchObject({ ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' });
      // The same door answers the next request, at the limit, as before.
      expect(ask(operation, 'x'.repeat(REQUEST_TEXT_LIMIT)), operation).toMatchObject({ ok: true });
    }
  } finally {
    door.close();
  }
});
