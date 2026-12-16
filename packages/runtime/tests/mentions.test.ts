import { KINDS } from '@inventarch/language';
import { expect, it } from 'vitest';
import { Door, context, select } from '../src/index.js';
import {
  MENTION_LIMIT,
  REQUEST_TEXT_LIMIT,
  admit,
  mentionIndex,
  mentions,
  resolveMention,
  subjectMention,
} from '../src/mentions.js';
import type { Span } from '../src/mentions.js';
import { database, methodId, playbook, put, workspace } from './workspace.js';

const budget = { tokens: 100000, records: 1000 };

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

it('holds the request limits at 262,144 UTF-16 code units and 4,096 mentions', () => {
  // Literal values: a change to either limit is a change of contract, made here as well as in the code.
  expect(REQUEST_TEXT_LIMIT).toBe(262_144);
  expect(MENTION_LIMIT).toBe(4_096);
});

it('scans a text at the request limit in linear time, however it is built', () => {
  const [kind] = KINDS;
  const fill = (unit: string, tail = '') => unit.repeat(Math.floor((262_144 - tail.length) / unit.length)) + tail;
  // Each text with its exact outcome: the number of mentions, or the refusal.
  const texts: [string, string, number | 'refused'][] = [
    // A long word run with no slash, and ones that end in a slash or a wrong kind: each start used to rescan the run.
    ['hyphen run', fill('a-'), 0],
    ['hyphen run, then a slash', fill('a-', 'a/'), 0],
    ['hyphen run, then a wrong kind', fill('a-', 'a/zzz/b/c'), 0],
    ['slashes without kinds', fill('ab/'), 0],
    ['unterminated quote', '@a "' + 'x'.repeat(262_144 - 4), 0],
    // Kind words chained by slashes read as identities, more of them than the limit admits.
    ['chained kind words', fill(`${kind}/`), 'refused'],
    // Exactly the limit's mentions, each followed by a word run with no slash.
    [
      'mentions between word runs',
      Array.from({ length: 4_096 }, (_, i) => `${kind}/n${i} ${'a-'.repeat(20)}`).join(' '),
      4_096,
    ],
  ];
  for (const [name, text, expected] of texts) {
    expect(text.length, name).toBeLessThanOrEqual(262_144);
    const started = performance.now();
    let outcome: number | 'refused';
    try {
      outcome = mentions(text).length;
    } catch (error) {
      expect(error, name).toMatchObject({ code: 'IA-RUNTIME-REQUEST-INVALID' });
      outcome = 'refused';
    }
    expect(outcome, name).toBe(expected);
    // A linear scan takes milliseconds here; the bound leaves room for a slow machine.
    expect(performance.now() - started, name).toBeLessThan(1000);
  }
});

it('admits exactly 4,096 mentions and refuses 4,097, dense or overlapping', () => {
  const [kind] = KINDS;
  const names = (count: number) => Array.from({ length: count }, (_, i) => `${kind}/n${i}`).join(' ');
  expect(mentions(names(4_096))).toHaveLength(4_096);
  const over = refusal(() => mentions(names(4_097)));
  expect(over).toMatchObject({ code: 'IA-RUNTIME-REQUEST-INVALID' });
  expect(over.message).toContain('at most 4096');
  // Overlapping matches count once: each sigil also holds a kind/name the later pattern no longer keeps.
  const overlapping = Array.from({ length: 4_096 }, (_, i) => `@x ${kind}/n${i}`).join(' ');
  expect(mentions(overlapping)).toHaveLength(4_096);
  // A later form's match before every span an earlier form kept still counts them: 4,096 sigils, then one identity
  // ahead of them all, are 4,097. The same identity inside a sigil overlaps it, and the count stays 4,096.
  const sigils = Array.from({ length: 4_096 }, (_, i) => `@x n${i}`).join(' ');
  expect(refusal(() => mentions(`${methodId} ${sigils}`))).toMatchObject({ code: 'IA-RUNTIME-REQUEST-INVALID' });
  expect(mentions(`@x "${methodId}" ${sigils.slice(sigils.indexOf(' @x n1') + 1)}`)).toHaveLength(4_096);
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
    const tooMany = Array.from({ length: 4_097 }, (_, i) => `${kind}/n${i}`).join(' ');
    // A supplementary character is two UTF-16 code units: the limit counts them, not characters.
    const emoji = '\u{1F600}';
    for (const operation of ['context', 'select'] as const) {
      const long = ask(operation, 'x'.repeat(262_145));
      expect(long).toMatchObject({ ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' });
      expect((long as { message: string }).message).toContain('262145 UTF-16 code units; send at most 262144');
      expect(ask(operation, emoji.repeat(131_073))).toMatchObject({
        ok: false,
        message: expect.stringContaining('262146 UTF-16 code units'),
      });
      expect(ask(operation, tooMany)).toMatchObject({ ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' });
      // The same door answers the next request, at the limit, as before.
      expect(ask(operation, 'x'.repeat(262_144)), operation).toMatchObject({ ok: true });
      expect(ask(operation, emoji.repeat(131_072)), operation).toMatchObject({ ok: true });
    }
  } finally {
    door.close();
  }
});

/** The handle, with each call to the named methods counted; every method still runs on the handle itself. */
function counting<T extends object>(
  handle: T,
  names: readonly string[],
): { readonly handle: T; readonly calls: Record<string, number> } {
  const calls: Record<string, number> = Object.fromEntries(names.map((name) => [name, 0]));
  const proxy = new Proxy(handle, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        if (typeof property === 'string' && property in calls) calls[property]! += 1;
        return method.apply(target, args);
      };
    },
  });
  return { handle: proxy, calls };
}

it('refuses over the limits before a scope is resolved or the text searched, and before an incomplete coordinate', () => {
  const db = database(workspace());
  try {
    const within = db.resolveScope().token,
      [kind] = KINDS,
      tooMany = Array.from({ length: 4_097 }, (_, i) => `${kind}/n${i}`).join(' ');
    const { handle, calls } = counting(db, ['resolveScope', 'search', 'records']);
    // A text refused for either bound is not classified: the classifier reads the whole text.
    let classified = 0;
    const classifier = {
      classify: () => {
        classified += 1;
        return 'context' as const;
      },
    };
    for (const text of ['x'.repeat(262_145), tooMany]) {
      // The primitive is missing: the bounds still answer first.
      expect(
        refusal(() => context(handle, { within, text, coordinate: { phase: 'act' } }, budget, { classifier })),
      ).toMatchObject({
        code: 'IA-RUNTIME-REQUEST-INVALID',
      });
      expect(
        refusal(() =>
          select(handle, { within, text, coordinate: { phase: 'act', primitive: 'Decision' } }, [methodId], {
            classifier,
          }),
        ),
      ).toMatchObject({ code: 'IA-RUNTIME-REQUEST-INVALID' });
    }
    expect(classified, 'classified a text refused for its bounds').toBe(0);
    expect(calls).toEqual({ resolveScope: 0, search: 0, records: 0 });
    // The same classifier is asked about a text within the bounds: the counter above can see it.
    context(handle, { within, text: 'a short request', coordinate: { phase: 'act', primitive: 'Decision' } }, budget, {
      classifier,
    });
    expect(classified).toBe(1);
  } finally {
    db.close();
  }
});

it('resolves a mention repeated, or spelled in another case, once', () => {
  const db = database(workspace());
  try {
    const within = db.resolveScope().token,
      { handle, calls } = counting(db, ['resolve']);
    const spellings = ['@agent agent-steward', '@AGENT agent-steward', '@agent AGENT-STEWARD', '@Agent Agent-Steward'];
    const text = Array.from({ length: 200 }, (_, i) => spellings[i % spellings.length]).join(' ');
    const got = context(handle, { within, text, coordinate: { phase: 'act', primitive: 'Decision' } }, budget);
    expect(got.ok).toBe(true);
    // Every spelling resolves alike (a sigil's word and name in any case): resolved once for all 200 mentions.
    expect(calls['resolve']).toBe(1);
  } finally {
    db.close();
  }
});

it('resolves a typed subject that carries data it does not read, of any kind', () => {
  const db = database(workspace());
  try {
    const within = db.resolveScope().token;
    // A host's own metadata on the reference, a bigint among it, is neither read nor serialized.
    const subject = { kind: 'identity', identity: methodId, host: { seen: 1n } } as never;
    const got = context(db, { within, text: '', subject, coordinate: { phase: 'act', primitive: 'Decision' } }, budget);
    expect(got.ok).toBe(true);
  } finally {
    db.close();
  }
});

it("merges each pattern's matches with the spans kept in one pass, however many there are", () => {
  /** How often `admit` reads a kept span: each at most a few times when it merges in one pass. */
  const reads = (kept: Span[], found: Span[]): number => {
    let count = 0;
    const watched = new Proxy(kept, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) count += 1;
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    admit(watched, found);
    return count;
  };
  for (const n of [512, 2_048]) {
    const kept = Array.from({ length: n }, (_, i) => ({ start: i * 10, end: i * 10 + 4 }));
    const after = Array.from({ length: n }, (_, i) => ({ start: n * 10 + i * 10, end: n * 10 + i * 10 + 4 }));
    const overlapping = Array.from({ length: n }, (_, i) => ({ start: i * 10 + 2, end: i * 10 + 6 }));
    const between = Array.from({ length: n }, (_, i) => ({ start: i * 10 + 5, end: i * 10 + 9 }));
    for (const [name, found] of [
      ['after', after],
      ['overlapping', overlapping],
      ['between', between],
    ] as const)
      expect(reads(kept, found), `${name} ${n}`).toBeLessThanOrEqual(4 * (kept.length + found.length));
    // Many matches inside one kept span, as kind/name pairs inside one quoted sigil: the work stays linear in total.
    const one = [{ start: 0, end: n * 10 }],
      inside = Array.from({ length: n }, (_, i) => ({ start: i * 10 + 1, end: i * 10 + 5 }));
    expect(reads(one, inside), `inside ${n}`).toBeLessThanOrEqual(4 * (one.length + inside.length));
  }
});

it('reads a name shared by several records once, whatever fragments its mentions ask for', () => {
  const db = database(workspace());
  try {
    const within = db.resolveScope().token;
    // Two records with one kind and name: every mention of that name is ambiguous, whatever its fragment.
    const node = (system: string) =>
      ({
        identity: `${system}/definition/procedure/twin`,
        kind: 'definition',
        name: 'twin',
        displayName: 'Twin',
      }) as never;
    const index = mentionIndex([node('a-system'), node('b-system')]);
    const bucket = index.named.get('twin')! as unknown[];
    let reads = 0;
    (index.named as Map<string, unknown>).set(
      'twin',
      new Proxy(bucket, {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
          return Reflect.get(target, property, receiver) as unknown;
        },
      }),
    );
    for (let i = 0; i < 100; i++)
      expect(resolveMention(db, within, index, subjectMention(`definition/twin#cell-${i}`))).toEqual({
        detail: 'IA-GRAPH-TARGET-AMBIGUOUS',
      });
    expect(reads).toBeLessThanOrEqual(4);
  } finally {
    db.close();
  }
});

it("keeps an identity's own case: one spelled in another case is another reference, resolved on its own", () => {
  const db = database(workspace());
  try {
    const within = db.resolveScope().token,
      { handle, calls } = counting(db, ['resolve']),
      index = mentionIndex(db.records({ within }));
    expect(resolveMention(handle, within, index, subjectMention(methodId))).toMatchObject({
      node: { identity: methodId },
    });
    expect(resolveMention(handle, within, index, subjectMention(methodId.toUpperCase()))).toEqual({
      detail: 'IA-GRAPH-TARGET-MISSING',
    });
    expect(resolveMention(handle, within, index, subjectMention(methodId))).toMatchObject({
      node: { identity: methodId },
    });
    expect(calls['resolve']).toBe(2);
  } finally {
    db.close();
  }
});

it('resolves a typed subject from the fields it reads once, and includes the record it names', () => {
  const root = workspace();
  // A record only a subject or mention brings in: it has no act cell.
  put(
    root,
    '.ia/src/mentioned.ia',
    playbook('mentioned', '', '    learn\n      primary Learning\n      Learning means "Later"\n'),
  );
  const db = database(root);
  try {
    const id = 'governance-system/definition/procedure/mentioned',
      within = db.resolveScope().token;
    let reads = 0;
    const subject = {
      kind: 'identity',
      get identity() {
        reads += 1;
        return id;
      },
      host: { seen: 1n },
    } as never;
    const got = context(db, { within, text: '', subject, coordinate: { phase: 'act', primitive: 'Decision' } }, budget);
    if (!got.ok) throw new Error(JSON.stringify(got));
    expect(got.packet.included.find((entry) => entry.identity === id)).toMatchObject({ step: 5 });
    expect(reads).toBe(1);
    // A sigil repeated in four spellings and one other sigil: each answer is its own.
    const { handle, calls } = counting(db, ['resolve']);
    const spellings = ['@playbook mentioned', '@PLAYBOOK mentioned', '@playbook MENTIONED', '@agent agent-steward'];
    const mixed = context(
      handle,
      {
        within,
        text: Array.from({ length: 40 }, (_, i) => spellings[i % 4]).join(' '),
        coordinate: { phase: 'act', primitive: 'Decision' },
      },
      budget,
    );
    if (!mixed.ok) throw new Error(JSON.stringify(mixed));
    expect(calls['resolve']).toBe(2);
    expect(mixed.packet.included.some((entry) => entry.identity === id && entry.step === 5)).toBe(true);
  } finally {
    db.close();
  }
});

it('reads the subject once, as it reads the text, token and revision, so a getter cannot hand it another value', () => {
  const root = workspace();
  // A record only a subject or mention brings in: it has no act cell.
  put(
    root,
    '.ia/src/mentioned.ia',
    playbook('mentioned', '', '    learn\n      primary Learning\n      Learning means "Later"\n'),
  );
  const db = database(root);
  try {
    const id = 'governance-system/definition/procedure/mentioned',
      within = db.resolveScope().token;
    /** A request whose subject names the record on its first read and is gone on every later one. */
    const asking = (): { readonly request: never; readonly reads: () => number } => {
      let reads = 0;
      const request = {
        within,
        text: '',
        coordinate: { phase: 'act', primitive: 'Decision' },
        get subject() {
          reads += 1;
          return reads === 1 ? '@playbook mentioned' : undefined;
        },
      };
      return { request: request as never, reads: () => reads };
    };
    // Read twice, the second answer reached the subject's parser as if it were a typed reference: a plain TypeError.
    const asked = asking(),
      got = context(db, asked.request, budget);
    if (!got.ok) throw new Error(JSON.stringify(got));
    expect(got.packet.included.find((entry) => entry.identity === id)).toMatchObject({ step: 5 });
    expect(asked.reads()).toBe(1);
    const chosen = asking();
    expect(select(db, chosen.request, [id])).toMatchObject({
      ok: true,
      selection: { entry: { identity: id, step: 5 } },
    });
    expect(chosen.reads()).toBe(1);
  } finally {
    db.close();
  }
});

it('refuses an evicted token, or a text over its bounds, before it reads the subject', () => {
  const db = database(workspace());
  try {
    // An evicted token: 4,096 newer scopes leave the oldest unheld (db D08c).
    const evicted = db.resolveScope().token;
    for (let held = 0; held < 4_096; held++) db.resolveScope();
    const within = db.resolveScope().token;
    let reads = 0;
    /** A request whose subject getter throws: a refusal that comes first never calls it. */
    const request = (token: string, text: string, phase = 'act'): never =>
      ({
        within: token,
        text,
        coordinate: { phase, primitive: 'Decision' },
        get subject(): string {
          reads += 1;
          throw new Error('The subject was read');
        },
      }) as never;
    const cases: readonly (readonly [token: string, text: string, phase?: string])[] = [
      [evicted, 'a short request'],
      [within, 'x'.repeat(262_145)],
      // A coordinate the request refuses: the subject is read after it.
      [within, 'a short request', 'unknown'],
    ];
    const refused = cases.flatMap(([token, text, phase]) => [
      refusal(() => context(db, request(token, text, phase), budget)),
      refusal(() => select(db, request(token, text, phase), [methodId])),
    ]);
    const stale = expect.objectContaining({ code: 'IA-DB-STALE' }),
      long = expect.objectContaining({
        code: 'IA-RUNTIME-REQUEST-INVALID',
        message: expect.stringContaining('262145 UTF-16 code units'),
      });
    const coordinate = expect.objectContaining({ code: 'IA-GRAPH-COORDINATE-VALUE-UNKNOWN' });
    expect(refused).toEqual([stale, stale, long, long, coordinate, coordinate]);
    expect(reads).toBe(0);
  } finally {
    db.close();
  }
});
