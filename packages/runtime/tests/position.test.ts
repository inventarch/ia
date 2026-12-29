import { createHash } from 'node:crypto';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const flip = vi.hoisted(() => ({ plain: false }));
vi.mock('../src/written-names.js', () => ({
  get WRITE_PLAIN_NAMES() {
    return flip.plain;
  },
}));
import { readInputs } from '@inventarch/db';
import type { Handle } from '@inventarch/db';
import { stableSerialize } from '@inventarch/graph';
import { PHASES, SHAPES } from '@inventarch/language';
import type { Phase } from '@inventarch/language';
import { K0, RuntimeError, context, normalizeScopeKey, position, positionBody, resolveScopeKey } from '../src/index.js';
import type { LoadedRecord, PositionBody, ScopeKey } from '../src/index.js';
import {
  database,
  declare,
  freshInit,
  law,
  lawId,
  lawPath,
  methodPath,
  packetFixture,
  playbook,
  put,
  workspace,
  workspacePath,
} from './workspace.js';

// R15: body(K) over the conformance
// corpus. The golden bodies are regenerated only by `node packages/runtime/tests/golden/write.mjs`, which sets
// IA_POSITION_GOLDEN=write for the golden case alone; their diff is reviewed with the change that makes it.
const foundation = 'workspace-system/definition/workspace/foundation-workspace',
  governanceSystem = 'floor/definition/system/governance-system',
  check = 'compliance-system/check/gate/instance-schema-check',
  contract = 'compliance-system/contract/signature/foundation-authoring-contract',
  procedure = 'governance-system/definition/procedure/sample-procedure',
  records = '.ia/src/systems/governance-system/records';
const GOLDEN: Readonly<Record<string, Partial<ScopeKey>>> = {
  k0: {},
  'governance-at-law': { seat: lawId, shape: 'governance' },
  // The law's `enforced-by` row holds only at act (R15): its check loads there.
  'governance-at-law-act': { seat: lawId, shape: 'governance', phase: 'act' },
  'sequence-depth-2': { shape: 'sequence', depth: 2 },
  'word-law': { seat: governanceSystem, shape: 'governance', word: 'law' },
};
const bodyOf = (db: Handle, within: string, partial: Partial<ScopeKey> = {}): PositionBody =>
  positionBody(db, within, resolveScopeKey(db, within, normalizeScopeKey(partial)));
const ids = (entries: readonly object[]) => entries.map((entry) => ('identity' in entry ? entry.identity : undefined));

it('matches the golden bodies of K0 and three keys over the conformance corpus, the revision asserted apart', () => {
  const db = database(workspace()),
    within = db.resolveScope().token;
  for (const [name, partial] of Object.entries(GOLDEN)) {
    const body = bodyOf(db, within, partial);
    expect(body.revision).toBe(db.revision);
    expect(body.format, name).toBe('ia.position-body.v1');
    expect(Object.hasOwn(body, 'formatVersion'), name).toBe(false);
    const file = resolve(import.meta.dirname, 'golden', `${name}.json`),
      text = `${JSON.stringify({ ...body, revision: '<revision>' }, null, 2)}\n`;
    if (process.env['IA_POSITION_GOLDEN'] === 'write') writeFileSync(file, text);
    else expect(text, name).toBe(readFileSync(file, 'utf8'));
  }
});

it('matches the golden bodies under the plain names once the switch flips, the revision asserted apart', () => {
  flip.plain = true;
  try {
    const db = database(workspace()),
      within = db.resolveScope().token;
    for (const [name, partial] of Object.entries(GOLDEN)) {
      const body = bodyOf(db, within, partial);
      expect(body).toMatchObject({ format: 'position-body', formatVersion: 1 });
      const file = resolve(import.meta.dirname, 'golden', 'plain', `${name}.json`),
        text = `${JSON.stringify({ ...body, revision: '<revision>' }, null, 2)}\n`;
      if (process.env['IA_POSITION_GOLDEN'] === 'write') writeFileSync(file, text);
      else expect(text, name).toBe(readFileSync(file, 'utf8'));
    }
  } finally {
    flip.plain = false;
  }
});

it('gives K0 the pointer and tally shape: the seat alone loaded, the N system pointer lines and the frontier', () => {
  const db = database(workspace()),
    within = db.resolveScope().token,
    body = bodyOf(db, within);
  expect(body.key).toEqual(K0);
  expect(body.seat).toEqual({ kind: 'workspace', identity: foundation });
  expect(ids(body.loaded)).toEqual([foundation]);
  // The workspace's composition.systems refs are the N system pointer lines, at cost 0, with the field that reaches
  // them.
  const systems = body.pointers.filter((p) => p.via.by === 'field' && p.via.field === 'composition.systems');
  expect(ids(systems)).toEqual(
    ['agent-system', 'compliance-system', 'governance-system', 'session-system', 'workspace-system'].map(
      (name) => `floor/definition/system/${name}`,
    ),
  );
  expect(
    systems.every((p) => p.word === 'system' && p.hop === 0 && p.via.by === 'field' && p.via.from === foundation),
  ).toBe(true);
  // The required contract is one hop in focus past the seat: tallied with its system's steward, never entered.
  expect(body.frontier).toEqual([
    {
      system: 'compliance-system',
      kind: 'contract',
      steward: 'agent-system/binding/agent/compliance-steward',
      count: 1,
    },
  ]);
  expect(body.pointers.some((p) => p.identity === contract)).toBe(false);
  // Budget 0 loads none of the six seeds the composition holds; each is a pointer. The sample principle, whose
  // subject-kind is the workspace's kind, applies by word (R17).
  expect(body.counts).toEqual({
    composition: 6,
    seeds: 7,
    loaded: 1,
    rules: 0,
    pointers: 6,
    appliesByWord: 1,
    frontier: 1,
    truncatedLoaded: 6,
    truncatedPointers: 0,
    truncatedAppliesByWord: 0,
  });
  // The conformance workspace declares no sources: no capture members, named, and no refusal.
  expect(body.unknowns).toEqual([
    expect.objectContaining({
      kind: 'sources',
      subject: foundation,
      message: expect.stringContaining('workspace declares no sources'),
    }),
  ]);
  expect(body.widening).toEqual({
    deeper: { shape: 'context', phase: 'orient', depth: 1, budget: 0 },
    reseat: { shape: 'context', phase: 'orient', depth: 1, budget: 16 },
  });
  expect(Object.isFrozen(body) && Object.isFrozen(body.pointers[0]!.via)).toBe(true);
});

it('gives equal keys byte-equal bodies, through every whole-workspace token and handle of one revision', () => {
  const root = workspace(),
    db = database(root),
    other = database(root);
  for (const [, partial] of Object.entries(GOLDEN)) {
    const first = JSON.stringify(bodyOf(db, db.resolveScope().token, partial));
    expect(JSON.stringify(bodyOf(db, db.resolveScope().token, partial))).toBe(first);
    expect(JSON.stringify(bodyOf(other, other.resolveScope().token, partial))).toBe(first);
  }
  // A token selecting every admitted identity reads the same records but is no whole-workspace scope (db PT5): its
  // body differs only by the `unread` note, in place of the admission findings it may not read.
  const every = db.resolveScope({ identities: db.records().map((r) => r.identity) }).token,
    whole = bodyOf(db, db.resolveScope().token),
    narrowed = bodyOf(db, every);
  expect(JSON.stringify({ ...narrowed, unknowns: whole.unknowns })).toBe(JSON.stringify(whole));
  expect(narrowed.unknowns).toEqual([...whole.unknowns, expect.objectContaining({ kind: 'unread' })]);
  // A key spelled with its defaults is the key they complete.
  const within = db.resolveScope().token;
  expect(
    JSON.stringify(bodyOf(db, within, { seat: lawId, shape: 'governance', phase: 'plan', depth: 1, budget: 16 })),
  ).toBe(JSON.stringify(bodyOf(db, within, { seat: lawId, shape: 'governance' })));
  expect(JSON.stringify(positionBody(db, within, resolveScopeKey(db, within, K0)))).toBe(
    JSON.stringify(bodyOf(db, within)),
  );
});

it('hops along the predicate focus in either direction, loading in the shape order and pointing out of focus', () => {
  const db = database(workspace()),
    within = db.resolveScope().token;
  // From the law, the check that enforces it is one `enforced-by` row away, declared by the law (the target). The row
  // holds only at phase act (`when phase is act and severity is blocking`), so the key names that phase.
  const governance = bodyOf(db, within, { seat: lawId, shape: 'governance', phase: 'act' });
  expect(governance.loaded[1]).toMatchObject({
    identity: check,
    hop: 1,
    via: { by: 'row', from: lawId, predicate: 'enforce', spelling: 'enforced-by', declaredBy: 'target' },
  });
  // `cited-by` is out of the governance focus: a pointer, not a hop.
  expect(governance.pointers).toEqual([
    expect.objectContaining({ identity: procedure, via: expect.objectContaining({ predicate: 'cite' }) }),
  ]);
  // From the workspace, the sequence focus follows `requires` out to the contract; depth 2 finds nothing further.
  const sequence = bodyOf(db, within, { shape: 'sequence', depth: 2 });
  expect(ids(sequence.loaded)).toEqual([foundation, contract]);
  expect(sequence.frontier).toEqual([]);
  expect(sequence.widening.deeper).toBeUndefined();
  // The governance order puts prime first: the check, primed by `governs` from the contract, ranks before the
  // convention and principle a @system seat composes, which no row primes. The law's row reaches the check at act.
  const system = bodyOf(db, within, { seat: governanceSystem, shape: 'governance', phase: 'act' });
  expect(ids(system.loaded)).toEqual([
    governanceSystem,
    check,
    'governance-system/governance/convention/sample-convention',
    'governance-system/governance/principle/sample-principle',
  ]);
  // The blocking law is reserved in rules, outside the budget, and is neither loaded nor a pointer.
  expect(ids(system.rules)).toEqual([lawId]);
  expect(system.pointers.some((p) => p.identity === lawId)).toBe(false);
  // A record keeps what first reached it: at depth 2 the check's `enforced-by` row reaches the seed law again, which
  // stays at hop 0 by word membership.
  expect(bodyOf(db, within, { seat: governanceSystem, shape: 'governance', phase: 'act', depth: 2 }).rules).toEqual([
    expect.objectContaining({ identity: lawId, hop: 0, via: { by: 'word', system: 'governance-system' } }),
  ]);
  // The system's word members arrive by word membership, its steward by its head.steward field.
  expect(system.pointers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ identity: procedure, via: { by: 'word', system: 'governance-system' } }),
      expect.objectContaining({
        identity: 'agent-system/binding/agent/governance-steward',
        via: { by: 'field', from: governanceSystem, field: 'head.steward', direction: 'out' },
      }),
    ]),
  );
});

it('orders by the total keys: band, then hop, then lane, and in governance prime, band, hop, then sev', () => {
  // Band, then hop: with the floor's taxonomy @system composed too, the six local records at hop 0 and those one hop
  // out (band 100) load before the taxonomy at hop 0 (band 10), the first band-10 pointer.
  const composed = workspace(),
    text = readFileSync(resolve(composed, workspacePath), 'utf8');
  put(composed, workspacePath, text.replace('@system session-system]', '@system session-system, @system taxonomy]'));
  const db = database(composed),
    within = db.resolveScope().token,
    taxonomy = 'floor/definition/system/taxonomy';
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const context = bodyOf(db, within, { shape: 'context' }),
    loaded = context.loaded.slice(1) as LoadedRecord[];
  expect(loaded.map((r) => [r.band, r.hop])).toEqual([...Array(6).fill([100, 0]), ...Array(10).fill([100, 1])]);
  expect(loaded).toContainEqual(expect.objectContaining({ identity: contract, hop: 1 }));
  expect(context.pointers.find((p) => p.band === 10)).toMatchObject({ identity: taxonomy, hop: 0 });
  const bands = context.pointers.map((p) => p.band);
  expect(bands).toEqual([...bands].sort((a, b) => b - a));
  // In governance prime leads: the contract the seat requires (primed by `governs`) points first, then by band.
  expect(ids(bodyOf(db, within, { shape: 'governance' }).pointers)).toEqual([
    contract,
    ...['agent-system', 'compliance-system', 'governance-system', 'session-system', 'workspace-system'].map(
      (name) => `floor/definition/system/${name}`,
    ),
    'workspace-system/definition/distribution/foundation-distribution',
    taxonomy,
  ]);

  // Lane: the foundation workspace capturing every authored record composes definitions and contracts alike at band
  // 100 and hop 0; the budget of 16 takes definitions only, and the contracts are pointers.
  const lanes = workspace();
  declare(lanes, ['.ia/src @authored']);
  const all = database(lanes),
    members = bodyOf(all, all.resolveScope().token, { shape: 'context' });
  expect(members.loaded.slice(1).map((e) => [(e as LoadedRecord).lane, (e as LoadedRecord).hop])).toEqual(
    Array(16).fill(['definitions', 0]),
  );
  expect(members.pointers).toContainEqual(
    expect.objectContaining({
      identity: contract,
      lane: 'contracts',
      hop: 0,
      via: expect.objectContaining({ by: 'membership' }),
    }),
  );

  // Sev, after prime, band and hop: among the laws no row primes, advisory before informational; among two records
  // primed by `enforce`, the seed at hop 0 before the check at hop 1 whatever their severities. Rules, two blocking
  // laws, take the governance order under every shape.
  const severities = workspace(),
    advisoryCheck = 'compliance-system/check/gate/advisory-check',
    blocking = 'governance-system/governance/law/a-block';
  for (const [name, severity, more] of [
    ['a-info', 'informational', ''],
    ['b-adv', 'advisory', ''],
    ['a-block', 'blocking', ''],
    ['e-info', 'informational', '  relationships\n    enforced-by @check advisory-check\n'],
  ] as const)
    put(severities, `${records}/${name}.ia`, law(name, severity, more));
  put(
    severities,
    '.ia/src/systems/compliance-system/checks/advisory-check.ia',
    '#! ia 1.0\n@check advisory-check\n  meaning\n    says "Fixture advisory check."\n    answers "What does it check?"\n  check\n    runs COMP-SCHEMA\n    scope "fixture"\n  governance\n    severity advisory\n',
  );
  const sev = database(severities),
    token = sev.resolveScope().token;
  expect(sev.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const ranked = bodyOf(sev, token, { seat: governanceSystem, shape: 'governance', phase: 'act' });
  expect(ids(ranked.loaded)).toEqual([
    governanceSystem,
    check,
    'governance-system/governance/law/e-info',
    advisoryCheck,
    'governance-system/governance/convention/sample-convention',
    'governance-system/governance/law/b-adv',
    'governance-system/governance/principle/sample-principle',
    'governance-system/governance/law/a-info',
  ]);
  expect(ids(ranked.rules)).toEqual([lawId, blocking]);
  // Under context the law is one `cites` hop from the procedure and the row-less law at hop 0; prime still leads, the
  // law primed by its `enforced-by` row, which holds at act.
  const cited = bodyOf(sev, token, { seat: governanceSystem, shape: 'context', phase: 'act' });
  expect(cited.rules.map((r) => [r.identity, r.hop])).toEqual([
    [lawId, 1],
    [blocking, 0],
  ]);
});

it('ranks an adopted record primed by a row before a local one no row primes, then local before adopted', () => {
  const root = workspace(null),
    vendor = 'vendor/foundation';
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(root, vendor, '.ia/src'), {
    recursive: true,
  });
  const pinned = readInputs(resolve(root, vendor), { adopted: [] })
    .sources.filter((s) => !s.path.startsWith('.ia/src/floor/'))
    .map(({ path, text }) => ({ path, text }));
  const revision = createHash('sha256').update(stableSerialize(pinned)).digest('hex');
  put(
    root,
    '.ia/workspace.json',
    JSON.stringify({ version: 1, adopted: [{ id: 'foundation', path: vendor, revision }] }),
  );
  put(
    root,
    '.ia/src/systems/workspace-system/records/local-workspace.ia',
    '#! ia 1.0\n@workspace local-workspace\n  meaning\n    says "The local boundary."\n    answers "What is local?"\n  composition\n    systems [@system governance-system]\n    sources [".ia/src @authored"]\n  relationships\n    requires @contract foundation-authoring-contract\n',
  );
  put(root, `${records}/local-rule.ia`, law('local-rule', 'advisory'));
  const db = database(root),
    within = db.resolveScope().token,
    local = 'workspace-system/definition/workspace/local-workspace';
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  // The adopted contract (band 90) is primed by `governs`; the local law (band 100) and the adopted @system (band 90)
  // tie at prime 5, so band decides between them.
  const body = bodyOf(db, within, { seat: local, shape: 'governance', budget: 0 });
  expect(body.pointers.map((p) => [p.identity, p.band])).toEqual([
    [contract, 90],
    ['governance-system/governance/law/local-rule', 100],
    [governanceSystem, 90],
  ]);
});

// An installed or adopted @workspace may declare the root its own records sit in, as the bundled base's
// language-workspace declares `.ia/src @authored` in the store. Its @system records are still seated in the
// repository's workspace, so what the repository authors under their words is inside the closure.
it("seats an adopted @system in the repository's workspace though its adopted @workspace declares its root", () => {
  const root = workspace(null),
    vendor = 'vendor/foundation';
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(root, vendor, '.ia/src'), {
    recursive: true,
  });
  declare(resolve(root, vendor), ['.ia/src @authored']);
  const pinned = readInputs(resolve(root, vendor), { adopted: [] })
    .sources.filter((s) => !s.path.startsWith('.ia/src/floor/'))
    .map(({ path, text }) => ({ path, text }));
  const revision = createHash('sha256').update(stableSerialize(pinned)).digest('hex');
  put(
    root,
    '.ia/workspace.json',
    JSON.stringify({ version: 1, adopted: [{ id: 'foundation', path: vendor, revision }] }),
  );
  put(
    root,
    '.ia/src/systems/workspace-system/records/local-workspace.ia',
    '#! ia 1.0\n@workspace local-workspace\n  meaning\n    says "The local boundary."\n    answers "What is local?"\n  composition\n    systems [@system governance-system]\n    sources [".ia/src @authored"]\n',
  );
  put(root, `${records}/no-secrets.ia`, law('no-secrets', 'blocking', '  subject\n    covers ["src/**"]\n'));
  const db = database(root),
    within = db.resolveScope().token,
    local = 'governance-system/governance/law/no-secrets';
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  // The adopted foundation workspace declares the root the adopted @system sits in.
  expect(db.roots().map((r) => r.workspace)).toContain(foundation);
  const body = bodyOf(db, within, { seat: governanceSystem, shape: 'governance' });
  // The local blocking law is a word member of the seat inside the repository's closure: reserved, never a pointer.
  expect(ids(body.rules)).toEqual(expect.arrayContaining([local, lawId]));
  expect(body.pointers.some((p) => p.identity === local)).toBe(false);
  expect(body.unknowns.filter((u) => u.kind === 'sources')).toEqual([]);
});

it('shares explicitly declared rules with a domain while retaining the repository seat and private boundaries', () => {
  const root = freshInit(
    readFileSync(packetFixture, 'utf8').replace(
      'sources [".ia/src @authored"]',
      'sources [".ia/src @authored", ".ia/src/shared @authored"]',
    ),
  );
  for (const name of ['domain', 'other']) {
    put(
      root,
      `.ia/src/scopes/${name}/workspace.ia`,
      `#! ia 1.0
@workspace ${name}
  meaning
    says "The ${name} boundary."
    answers "Which records belong to ${name}?"
  composition
    systems [@system governance-system]
    sources [".ia/src/shared @authored", ".ia/src/scopes/${name} @authored"]
`,
    );
    put(
      root,
      `.ia/src/scopes/${name}/law.ia`,
      law(`${name}-rule`, 'blocking', '  subject\n    subject-word workspace\n'),
    );
  }
  put(root, '.ia/src/shared/law.ia', law('shared-rule', 'blocking', '  subject\n    subject-word workspace\n'));
  const db = database(root),
    within = db.resolveScope().token;
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const repository = bodyOf(db, within);
  expect(repository.seat).toMatchObject({ identity: 'workspace-system/definition/workspace/demo' });
  expect(ids(repository.rules)).toContain('governance-system/governance/law/shared-rule');
  for (const name of ['domain', 'other']) {
    const body = bodyOf(db, within, { seat: `workspace-system/definition/workspace/${name}`, budget: 0 });
    expect(ids(body.rules)).toEqual(
      expect.arrayContaining([
        'governance-system/governance/law/shared-rule',
        `governance-system/governance/law/${name}-rule`,
      ]),
    );
    expect(ids(body.rules)).not.toContain(
      `governance-system/governance/law/${name === 'domain' ? 'other' : 'domain'}-rule`,
    );
    expect(body.unknowns.filter((u) => u.kind === 'sources')).toEqual([]);
  }
});

it('seeds by the kind or the lane focus: an authority-facet contract seeds governance by lane, context by kind', () => {
  const root = workspace(),
    system = '.ia/src/systems/compliance-system/system.ia',
    complianceSystem = 'floor/definition/system/compliance-system',
    authority = 'compliance-system/contract/authority/authority-contract';
  put(
    root,
    system,
    readFileSync(resolve(root, system), 'utf8').replace('facets [signature]', 'facets [signature, authority]'),
  );
  put(
    root,
    '.ia/src/systems/compliance-system/contracts/authority-contract.ia',
    '#! ia 1.0\n@contract authority-contract\n  facet authority\n  version "0.1.0"\n  meaning\n    says "Fixture authority."\n    answers "What authority holds?"\n  relationships\n    governs @check instance-schema-check\n',
  );
  const db = database(root),
    within = db.resolveScope().token;
  // Admitted, though no case covers it.
  expect(db.refused).toEqual([]);
  const seeded = (shape: ScopeKey['shape']) => bodyOf(db, within, { seat: complianceSystem, shape });
  // Its kind, contract, is no governance kind, but its lane is a governance lane.
  expect(seeded('governance').loaded).toContainEqual(
    expect.objectContaining({
      identity: authority,
      lane: 'authority',
      hop: 0,
      via: { by: 'word', system: 'compliance-system' },
    }),
  );
  // Its lane is no context or sequence lane, but its kind is a kind of both.
  for (const shape of ['context', 'sequence'] as const)
    expect(seeded(shape).loaded, shape).toContainEqual(expect.objectContaining({ identity: authority, hop: 0 }));
  // Neither is in the execution focus: a composition record, not a seed, so a pointer.
  const execution = seeded('execution');
  expect(ids(execution.loaded)).not.toContain(authority);
  expect(execution.pointers).toContainEqual(
    expect.objectContaining({
      identity: authority,
      lane: 'authority',
      hop: 0,
      via: { by: 'word', system: 'compliance-system' },
    }),
  );
});

it('counts what the budget truncates and tallies the pointers past 48 per word and owner system', () => {
  const db = database(workspace()),
    within = db.resolveScope().token,
    full = bodyOf(db, within, { seat: 'floor/definition/system/taxonomy', budget: 64 }),
    cut = bodyOf(db, within, { seat: 'floor/definition/system/taxonomy', budget: 3 });
  // |Σ ∪ C| beyond the seat: the taxonomy's word members and the kernel schemas it grounds one hop away.
  const candidates = full.counts.loaded - 1 + full.counts.truncatedLoaded;
  expect(candidates).toBeGreaterThan(64);
  expect(cut.counts.loaded).toBe(4);
  expect(cut.counts.truncatedLoaded).toBe(candidates - 3);
  // The truncated candidates are pointers: 48 listed, the rest tallied, every one counted once.
  expect(cut.counts.pointers).toBe(cut.counts.truncatedLoaded);
  expect(cut.pointers).toHaveLength(48);
  expect(cut.counts.truncatedPointers).toBe(cut.counts.pointers - 48);
  expect(cut.pointerTallies.reduce((sum, t) => sum + t.count, 0)).toBe(cut.counts.truncatedPointers);
  // One row per (owner system, word), several words of one system among them, sorted by system then word.
  expect(cut.pointerTallies.map((t) => [t.system, t.word, t.count])).toEqual([
    ['floor', 'schema', 14],
    ['taxonomy', 'lane', 6],
    ['taxonomy', 'move', 5],
    ['taxonomy', 'phase', 4],
    ['taxonomy', 'placement', 5],
    ['taxonomy', 'predicate', 18],
    ['taxonomy', 'primitive', 6],
    ['taxonomy', 'value-type', 6],
  ]);
  // The loaded records are the first of the shape's order, the listed pointers those after them.
  expect(ids(cut.loaded.slice(1))).toEqual(ids(full.loaded.slice(1, 4)));
  expect(ids(cut.pointers)).toEqual(ids(full.loaded.slice(4, 52)));
});

it('loads the seat plus only records of the word, follows other words as waypoints, and tallies only the word', () => {
  const root = workspace();
  declare(root, ['.ia/src @authored']);
  put(
    root,
    `${records}/advisory-rule.ia`,
    law('advisory-rule', 'advisory', '  relationships\n    enforced-by @check instance-schema-check\n'),
  );
  const many = Array.from({ length: 50 }, (_, i) => law(`many-${i}`, 'advisory').replace('#! ia 1.0\n', ''));
  put(root, `${records}/many-rules.ia`, `#! ia 1.0\n${many.join('\n')}`);
  const db = database(root),
    within = db.resolveScope().token,
    advisory = 'governance-system/governance/law/advisory-rule';
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  // What the word restricts: the loaded records, the pointers and their tallies. The rules are those of the body without
  // the word (R15), here the one blocking law.
  const words = (body: PositionBody) => [
    ...body.loaded.slice(1).map((e) => (e as LoadedRecord).word),
    ...body.pointers.map((p) => p.word),
    ...body.pointerTallies.map((t) => t.word),
  ];
  // The workspace's capture members of the word: the seat plus 16 laws loaded, the blocking one reserved.
  const members = bodyOf(db, within, { shape: 'governance', phase: 'act', word: 'law' });
  expect(members.loaded).toHaveLength(17);
  expect(members.loaded[0]).toMatchObject({ identity: foundation, word: 'workspace' });
  expect(new Set(words(members))).toEqual(new Set(['law']));
  expect(members.loaded.slice(1).every((e) => (e as LoadedRecord).via?.by === 'membership')).toBe(true);
  expect(ids(members.rules)).toEqual([lawId]);
  expect(members.counts).toMatchObject({ composition: 52, loaded: 17, rules: 1, pointers: 35, truncatedLoaded: 35 });
  // The same word at a @system seat, budget 0: 51 pointers, 48 listed and 3 tallied, all of them laws.
  const tallied = bodyOf(db, within, { seat: governanceSystem, shape: 'governance', budget: 0, word: 'law' });
  expect(ids(tallied.loaded)).toEqual([governanceSystem]);
  expect(new Set(words(tallied))).toEqual(new Set(['law']));
  expect(tallied.pointerTallies).toEqual([
    { system: 'governance-system', word: 'law', steward: 'agent-system/binding/agent/governance-steward', count: 3 },
  ]);
  // At depth 2 from the blocking law, the check is a waypoint: followed, never loaded or listed, and the advisory
  // law it enforces is loaded at hop 2.
  const waypoint = bodyOf(db, within, { seat: lawId, shape: 'governance', phase: 'act', depth: 2, word: 'law' });
  expect(ids(waypoint.loaded)).toEqual([lawId, advisory]);
  expect(waypoint.loaded[1]).toMatchObject({ hop: 2, via: { by: 'row', from: check, predicate: 'enforce' } });
  expect([...ids(waypoint.pointers), ...ids(waypoint.loaded)]).not.toContain(check);
  // Unfiltered, the check and the contract it enforces are loaded, and the procedure citing the law is a pointer.
  const unfiltered = bodyOf(db, within, { seat: lawId, shape: 'governance', phase: 'act', depth: 2 });
  expect(ids(unfiltered.loaded)).toEqual(expect.arrayContaining([lawId, check, contract, advisory]));
  expect(ids(unfiltered.pointers)).toContain(procedure);
  // The frontier counts only the word too: from the check at depth 0, the two laws it enforces, not the contract.
  expect(
    bodyOf(db, within, { seat: check, shape: 'governance', phase: 'act', depth: 0, word: 'law' }).frontier,
  ).toEqual([
    {
      system: 'governance-system',
      kind: 'governance',
      steward: 'agent-system/binding/agent/governance-steward',
      count: 2,
    },
  ]);
  expect(bodyOf(db, within, { seat: check, shape: 'governance', phase: 'act', depth: 0 }).frontier).toEqual([
    {
      system: 'compliance-system',
      kind: 'contract',
      steward: 'agent-system/binding/agent/compliance-steward',
      count: 1,
    },
    {
      system: 'governance-system',
      kind: 'governance',
      steward: 'agent-system/binding/agent/governance-steward',
      count: 2,
    },
  ]);
});

it('reserves a blocking law that claims a location seat through subject.covers alone, at budget 0', () => {
  const root = workspace(),
    text = readFileSync(resolve(root, lawPath), 'utf8');
  put(
    root,
    lawPath,
    text.replace(
      '  relationships\n',
      '  subject\n    covers ["src/billing/**", ".ia/work/claimed/**"]\n  relationships\n',
    ),
  );
  const db = database(root),
    within = db.resolveScope().token,
    path = 'src/billing/invoice.ts';
  const body = bodyOf(db, within, { seat: { path }, shape: 'context', phase: 'orient', depth: 0, budget: 0 });
  expect(body.seat).toEqual({ kind: 'location', path });
  // The location is no record: it loads as its path, alone.
  expect(body.loaded).toEqual([{ path }]);
  expect(body.rules).toEqual([
    expect.objectContaining({
      identity: lawId,
      word: 'law',
      via: { by: 'claim', matches: [{ field: 'subject.covers', selection: 'src/billing/**' }] },
    }),
  ]);
  expect(body.pointers.some((p) => p.identity === lawId)).toBe(false);
  // The repository's workspace the path is declared at is composition too, a pointer at budget 0.
  expect(body.pointers).toEqual([
    expect.objectContaining({ identity: foundation, via: { by: 'declared-at', rule: 'repository' } }),
  ]);
  expect(body.counts).toMatchObject({ composition: 2, loaded: 1, rules: 1, pointers: 1 });
  // A path nothing claims or is declared at is an empty composition, named, with the workspace as the widening key.
  const nothing = bodyOf(db, within, { seat: { path: '.ia/work/notes' }, depth: 0, budget: 0 });
  expect(nothing.loaded).toEqual([{ path: '.ia/work/notes' }]);
  expect(nothing.counts.composition).toBe(0);
  expect(nothing.unknowns[0]).toEqual({
    kind: 'seat',
    subject: '.ia/work/notes',
    message: "no record claims '.ia/work/notes' and none is declared at it; widening key: the workspace",
  });
  // A scope that leaves the claiming law out can say only that none of its records claims the path.
  const narrowed = db.resolveScope({
    identities: db.records().flatMap((r) => (r.identity === lawId ? [] : [r.identity])),
  });
  expect(
    bodyOf(db, narrowed.token, { seat: { path: '.ia/work/claimed/note.md' }, depth: 0, budget: 0 }).unknowns[0],
  ).toEqual({
    kind: 'seat',
    subject: '.ia/work/claimed/note.md',
    message:
      "no record in this scope claims '.ia/work/claimed/note.md' and none in it is declared at it; widening key: the workspace",
  });
  // A path the law claims but no record is declared at: the claim is composition, and the seat's unknown is named.
  const claimed = bodyOf(db, within, { seat: { path: '.ia/work/claimed/note.md' }, depth: 0, budget: 0 });
  expect(claimed.rules).toEqual([
    expect.objectContaining({
      identity: lawId,
      via: { by: 'claim', matches: [{ field: 'subject.covers', selection: '.ia/work/claimed/**' }] },
    }),
  ]);
  expect(claimed.unknowns.filter((u) => u.kind === 'seat')).toEqual([
    {
      kind: 'seat',
      subject: '.ia/work/claimed/note.md',
      message: "no admitted record in this scope is declared at '.ia/work/claimed/note.md'",
    },
  ]);
});

it("never enters another workspace's root: a record there is a pointer naming that workspace", () => {
  const root = workspace();
  declare(root, ['.ia/src @authored']);
  put(
    root,
    '.ia/src/systems/workspace-system/records/compliance-workspace.ia',
    '#! ia 1.0\n@workspace compliance-workspace\n  meaning\n    says "The compliance records\' own boundary."\n    answers "Which roots does it capture?"\n  composition\n    systems [@system compliance-system]\n    sources [".ia/src/systems/compliance-system @authored"]\n',
  );
  const db = database(root),
    within = db.resolveScope().token,
    other = 'workspace-system/definition/workspace/compliance-workspace';
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const body = bodyOf(db, within, { seat: lawId, shape: 'governance', phase: 'act' });
  // The law is the foundation workspace's member; the check that enforces it, at act, is the other workspace's.
  expect(ids(body.loaded)).toEqual([lawId]);
  expect(body.pointers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        identity: check,
        hop: 1,
        workspace: other,
        via: expect.objectContaining({ predicate: 'enforce' }),
      }),
    ]),
  );
  // Never entered, the check is no hop from which the contract could be reached.
  expect(body.frontier).toEqual([]);
  expect(body.unknowns.some((u) => u.kind === 'sources')).toBe(false);
  // With the word law, the check is of another word outside the closure: neither entered nor listed.
  const laws = bodyOf(db, within, { seat: lawId, shape: 'governance', phase: 'act', word: 'law' });
  expect([...ids(laws.loaded), ...ids(laws.pointers)]).toEqual([lawId]);
  // At the foundation workspace, the compliance-system @system its `composition.systems` names is composition of
  // the other workspace's root: a pointer naming it, at hop 0, never loaded or counted in the composition.
  const complianceSystem = 'floor/definition/system/compliance-system',
    seated = bodyOf(db, within, { seat: foundation, budget: 64 });
  expect(seated.pointers).toContainEqual(
    expect.objectContaining({
      identity: complianceSystem,
      hop: 0,
      workspace: other,
      via: { by: 'field', from: foundation, field: 'composition.systems', direction: 'out' },
    }),
  );
  expect(ids(seated.loaded)).not.toContain(complianceSystem);
  expect(seated.counts.composition).toBe(58);
  // A location in the compliance-system folder is declared at that @system, whose root the other workspace declares:
  // its closure is that workspace's, the @system its composition, and no sources unknown is named.
  const location = (shape: ScopeKey['shape']) =>
    bodyOf(db, within, { seat: { path: '.ia/src/systems/compliance-system/checks' }, shape });
  const governed = location('governance');
  expect(governed.unknowns).toEqual([]);
  expect(governed.counts.composition).toBe(1);
  expect(governed.pointers).toHaveLength(1);
  expect(governed.pointers[0]).toMatchObject({
    identity: complianceSystem,
    via: { by: 'declared-at', rule: 'system' },
  });
  expect(governed.pointers[0]!.workspace).toBeUndefined();
  expect(ids(location('context').loaded)).toContain(complianceSystem);
  // Two workspaces declaring roots leave the repository's own undecided: K0 is the empty composition, named.
  const k0 = bodyOf(db, within);
  expect(k0.seat).toEqual({ kind: 'workspace', unknown: 'undeclared' });
  expect(k0.loaded).toEqual([{ path: '' }]);
  expect(k0.counts).toMatchObject({ composition: 0, seeds: 1, loaded: 1, pointers: 0, frontier: 0 });
  expect(k0.unknowns.map((u) => u.kind)).toEqual(['seat']);
});

it('gives a seat no declared root holds no workspace: the fallback closure, named, its blocking law still reserved', () => {
  const root = workspace();
  // The repository's workspace declares only the workspace-system's folder: no root holds the governance-system.
  declare(root, ['.ia/src/systems/workspace-system @authored']);
  const db = database(root),
    within = db.resolveScope().token,
    fallback = expect.objectContaining({
      kind: 'sources',
      message: expect.stringContaining('no @workspace holds the seat'),
    });
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const system = bodyOf(db, within, { seat: governanceSystem, shape: 'governance', phase: 'act' });
  expect(ids(system.rules)).toEqual([lawId]);
  expect(ids(system.loaded)).toEqual([
    governanceSystem,
    check,
    'governance-system/governance/convention/sample-convention',
    'governance-system/governance/principle/sample-principle',
  ]);
  expect(system.unknowns).toEqual([fallback]);
  expect(system.unknowns[0]!.subject).toBeUndefined();
  // The workspace's own records are the ones outside that closure, pointers naming it.
  expect(system.pointers).toContainEqual(expect.objectContaining({ identity: foundation, workspace: foundation }));
  // Seated at the law, the check that enforces it at act is entered.
  const atLaw = bodyOf(db, within, { seat: lawId, shape: 'governance', phase: 'act' });
  expect(ids(atLaw.loaded)).toEqual([lawId, check]);
  expect(atLaw.unknowns).toEqual([fallback]);
  // The workspace itself keeps its closure: its capture members, no unknown.
  expect(bodyOf(db, within).unknowns).toEqual([]);
});

// R15: a conditional row is followed only where its condition holds at the key's
// coordinate, so the body agrees with graph traversal for the same coordinate.
it('follows a conditional row only where it holds at the key coordinate, as graph traversal gates it', () => {
  const db = database(workspace()),
    within = db.resolveScope().token;
  // The fixture law states `enforced-by @check instance-schema-check when phase is act and severity is blocking`.
  for (const phase of ['orient', 'plan', 'act', 'learn'] as const) {
    const partial = { seat: lawId, shape: 'governance', phase } as const,
      body = bodyOf(db, within, partial),
      coordinate = resolveScopeKey(db, within, normalizeScopeKey(partial)).coordinate.values,
      walk = db.traverse({ within, start: [lawId], follow: ['enforced-by'], depth: 1, coordinate });
    const reached = [...ids(body.loaded), ...ids(body.pointers), ...ids(body.rules)].includes(check);
    expect(reached, phase).toBe(phase === 'act');
    expect(walk.edges.length, phase).toBe(phase === 'act' ? 1 : 0);
    expect(walk.gated.length, phase).toBe(phase === 'act' ? 0 : 1);
    // A row that does not hold reaches nothing past it either: the contract the check enforces is no frontier.
    expect(body.frontier.length, phase).toBe(phase === 'act' ? 1 : 0);
  }
  // Read from the check's side the same row is gated alike: the law is its frontier at act only.
  const fromCheck = (phase: 'plan' | 'act') =>
    bodyOf(db, within, { seat: check, shape: 'governance', phase, depth: 0 }).frontier.find(
      (tally) => tally.system === 'governance-system',
    );
  expect(fromCheck('act')).toMatchObject({ kind: 'governance', count: 1 });
  expect(fromCheck('plan')).toBeUndefined();
  // The condition's severity term is read from the law that states the row: an advisory law's row holds at no phase.
  const advisory = workspace();
  put(
    advisory,
    lawPath,
    readFileSync(resolve(advisory, lawPath), 'utf8').replace('severity blocking\n', 'severity advisory\n'),
  );
  const loose = database(advisory),
    token = loose.resolveScope().token;
  expect(ids(bodyOf(loose, token, { seat: lawId, shape: 'governance', phase: 'act' }).loaded)).toEqual([lawId]);
});

it('reaches a task through a conditional requirement only at the phase it names', () => {
  const root = workspace();
  cpSync(resolve(import.meta.dirname, 'fixtures/delivery/base'), resolve(root, '.ia/src'), { recursive: true });
  const path = resolve(root, '.ia/src/work.ia');
  writeFileSync(
    path,
    readFileSync(path, 'utf8').replace('    requires @task guide\n', '    requires @task guide when phase is act\n'),
  );
  const db = database(root),
    within = db.resolveScope().token,
    notes = 'work-system/definition/task/release-notes',
    guide = 'work-system/definition/task/guide';
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  for (const phase of ['orient', 'plan', 'act'] as const) {
    const body = bodyOf(db, within, { seat: notes, shape: 'sequence', phase, depth: 1 });
    const entry = [...body.loaded, ...body.pointers].find((e) => 'identity' in e && e.identity === guide);
    if (phase === 'act')
      expect(entry, phase).toMatchObject({ hop: 1, via: { by: 'row', from: notes, predicate: 'require' } });
    else expect(entry, phase).toBeUndefined();
  }
});

it('names the unresolved rows of a loaded record on a whole-workspace scope; a narrowed one says it reads none', () => {
  const root = workspace();
  put(
    root,
    `${records}/dangling-rule.ia`,
    law('dangling-rule', 'advisory', '  relationships\n    enforced-by @check missing-check\n'),
  );
  // In one file of two laws, the second's dangling row; a procedure row its system does not consent to; and a
  // mandate whose participant no admitted @agent is.
  put(
    root,
    `${records}/pair.ia`,
    `${law('first-rule', 'advisory')}\n${law('second-rule', 'advisory', '  relationships\n    enforced-by @check missing-check\n').replace('#! ia 1.0\n', '')}`,
  );
  put(root, methodPath, `${readFileSync(resolve(root, methodPath), 'utf8')}    forbids @law sample-rule\n`);
  put(
    root,
    '.ia/src/systems/agent-system/records/ghost-mandate.ia',
    '#! ia 1.0\n@mandate ghost-mandate\n  meaning\n    says "A mandate for no admitted agent."\n    answers "Whom does it bind?"\n  governance\n    requires "Fixture statement."\n  authority\n    participant @agent ghost-agent\n',
  );
  const db = database(root),
    within = db.resolveScope().token,
    dangling = 'governance-system/governance/law/dangling-rule';
  expect(db.refused).toEqual([]);
  const whole = bodyOf(db, within, { seat: dangling, shape: 'governance' });
  expect(whole.unknowns).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'finding',
        subject: dangling,
        code: 'IA-GRAPH-TARGET-MISSING',
        path: `${records}/dangling-rule.ia`,
      }),
    ]),
  );
  const findings = (seat: string) =>
    bodyOf(db, within, { seat, shape: 'governance' })
      .unknowns.filter((u) => u.kind === 'finding')
      .map((u) => [u.subject, u.code]);
  expect(findings(procedure)).toEqual([[procedure, 'IA-GRAPH-EDGE-UNCONSENTED']]);
  expect(findings('agent-system/policy/mandate/ghost-mandate')).toEqual([
    ['agent-system/policy/mandate/ghost-mandate', 'IA-COMP-FIELD-REF-MISSING'],
  ]);
  // A finding is named on the loaded record whose span holds it, never on an earlier record of its file, and never
  // on a record that is only a pointer, as the procedure is at the law.
  expect(findings('governance-system/governance/law/second-rule')).toEqual([
    ['governance-system/governance/law/second-rule', 'IA-GRAPH-TARGET-MISSING'],
  ]);
  expect(findings('governance-system/governance/law/first-rule')).toEqual([]);
  const atLaw = bodyOf(db, within, { seat: lawId, shape: 'governance' });
  expect(atLaw.pointers).toContainEqual(expect.objectContaining({ identity: procedure }));
  expect(atLaw.unknowns.filter((u) => u.kind === 'finding')).toEqual([]);
  const narrowed = db.resolveScope({ identities: [dangling, check] }).token,
    body = bodyOf(db, narrowed, { seat: dangling, shape: 'governance' });
  expect(body.unknowns.filter((u) => u.kind === 'finding')).toEqual([]);
  expect(body.unknowns).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'unread' })]));
});

it('reads only through an explicit scope token', () => {
  const db = database(workspace()),
    within = db.resolveScope().token,
    resolved = resolveScopeKey(db, within, K0);
  for (const token of ['', undefined])
    expect(() => positionBody(db, token as unknown as string, resolved)).toThrow(
      expect.objectContaining({ code: 'IA-RUNTIME-REQUEST-INVALID' }),
    );
  expect(() => positionBody(db, 'forged', resolved)).toThrow(
    expect.objectContaining({ code: 'IA-DB-SCOPE-UNAVAILABLE' }),
  );
});

// #281: `rules` honours activation as `ia context` does (R04). A blocking law that activates on a phase alone applies
// only at that phase, and is listed in `omittedRules` with the contradictory term elsewhere; one that names an axis the
// key cannot bind (move) stays reserved, marked with the groups it waits on.
it('reserves a blocking rule only where its activation admits the coordinate, and names the rest', () => {
  const root = workspace(),
    planOnly = 'governance-system/governance/law/plan-only',
    onMove = 'governance-system/governance/law/on-move';
  put(root, `${records}/plan-only.ia`, law('plan-only', 'blocking', '  activation\n    activate when phase is plan\n'));
  put(
    root,
    `${records}/on-move.ia`,
    law('on-move', 'blocking', '  activation\n    activate when move is Execution and phase is act\n'),
  );
  const db = database(root),
    within = db.resolveScope().token;
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const plan = bodyOf(db, within, { seat: governanceSystem, shape: 'governance', phase: 'plan' });
  expect(ids(plan.rules)).toContain(planOnly);
  expect(plan.rules.find((r) => r.identity === planOnly)?.activation).toBeUndefined();
  expect(plan.omittedRules).toEqual([{ identity: onMove, word: 'law', detail: 'phase is act, request is plan' }]);
  const act = bodyOf(db, within, { seat: governanceSystem, shape: 'governance', phase: 'act' });
  expect(ids(act.rules)).not.toContain(planOnly);
  expect(act.omittedRules).toEqual([{ identity: planOnly, word: 'law', detail: 'phase is plan, request is act' }]);
  expect(act.rules.find((r) => r.identity === onMove)?.activation).toBe('phase is act and move is Execution');
  // Left out by activation, a rule is neither loaded, pointed to nor on the frontier.
  expect(ids(act.loaded)).not.toContain(planOnly);
  expect(act.pointers.some((p) => p.identity === planOnly)).toBe(false);
  expect(act.counts.rules).toBe(act.rules.length);
});

// #325: a record the walk would load is delivered only where its activation admits the coordinate too, as `ia context`
// delivers it (R04). An advisory law that activates on a phase alone loads at that phase only; elsewhere `omittedRules`
// names it with the contradictory term, and it is neither loaded, pointed to nor counted against the budget. One that
// names an axis the key cannot bind (move) loads, marked with the group it waits on.
it('loads a record only where its activation admits the coordinate, and names the rest', () => {
  const root = workspace(),
    planOnly = 'governance-system/governance/law/advisory-plan',
    onMove = 'governance-system/governance/law/advisory-move';
  put(
    root,
    `${records}/advisory-plan.ia`,
    law('advisory-plan', 'advisory', '  activation\n    activate when phase is plan\n'),
  );
  put(
    root,
    `${records}/advisory-move.ia`,
    law('advisory-move', 'advisory', '  activation\n    activate when move is Execution\n'),
  );
  const db = database(root),
    within = db.resolveScope().token;
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const key = { seat: governanceSystem, shape: 'governance' } as const,
    loadedAs = (body: PositionBody, identity: string) =>
      body.loaded.find((entry): entry is LoadedRecord => 'identity' in entry && entry.identity === identity);
  // Both advisory laws are word members of the @system seat, so the walk seeds them at every phase.
  const plan = bodyOf(db, within, { ...key, phase: 'plan' });
  expect(loadedAs(plan, planOnly)).toBeDefined();
  expect(loadedAs(plan, planOnly)?.activation).toBeUndefined();
  expect(plan.omittedRules).toEqual([]);
  const act = bodyOf(db, within, { ...key, phase: 'act' });
  expect(ids(act.loaded)).not.toContain(planOnly);
  expect(act.omittedRules).toEqual([{ identity: planOnly, word: 'law', detail: 'phase is plan, request is act' }]);
  expect(act.pointers.some((p) => p.identity === planOnly)).toBe(false);
  expect(loadedAs(act, onMove)?.activation).toBe('move is Execution');
  expect(loadedAs(plan, onMove)?.activation).toBe('move is Execution');
  // Left out, it takes no slot: a budget of exactly the records delivered loads them all and truncates none.
  const tight = bodyOf(db, within, { ...key, phase: 'act', budget: act.loaded.length - 1 });
  expect(ids(tight.loaded)).toEqual(ids(act.loaded));
  expect(tight.counts.truncatedLoaded).toBe(0);
  // The seat is what the key names: its loaded entry is there whatever its own activation, which is never tested.
  const seated = bodyOf(db, within, { seat: planOnly, shape: 'governance', phase: 'act' });
  expect(seated.loaded[0]).toMatchObject({ identity: planOnly });
  expect(seated.loaded[0]).not.toHaveProperty('activation');
  expect(seated.omittedRules).toEqual([]);
});

// #325: the record a body delivers for an identity at the key's phase is the occurrence `ia context` reads there. Graph
// G04 selects by phase before band, so an authored override (band 100) that activates at plan alone shadows the
// adopted record it overrides (band 90) at plan only; at act the adopted occurrence is the record, as `ia context`
// delivers it: loaded at its own band and digest, reserved or not by its own severity, applying by word with its own
// cell. None of the three is left out.
it("delivers the occurrence ia context reads at the key's phase: an override that cannot hold falls back", () => {
  const advice = 'governance-system/governance/law/fallback-advice',
    block = 'governance-system/governance/law/fallback-block',
    steps = 'governance-system/definition/procedure/fallback-steps',
    category = 'governance-system/governance/law/category-override',
    planOnly = '  activation\n    activate when phase is plan\n',
    applying = '  subject\n    subject-kind definition\n',
    cell = (phase: string, text: string) => `    ${phase}\n      primary Inference\n      Inference means "${text}"\n`;
  // The adopted records are unconditional and advisory; the authored overrides hold at plan, one of them blocking. A
  // fourth override activates on a category instead, which G04 does not select by: it is the record at every phase.
  const root = freshInit(undefined, {
    [`${records}/fallback-advice.ia`]: law('fallback-advice', 'advisory'),
    [`${records}/fallback-block.ia`]: law('fallback-block', 'advisory'),
    [`${records}/fallback-steps.ia`]: playbook('fallback-steps', applying, cell('act', 'adopted act.')),
    [`${records}/category-override.ia`]: law('category-override', 'advisory'),
  });
  put(root, `${records}/fallback-advice.ia`, law('fallback-advice', 'advisory', planOnly));
  put(root, `${records}/fallback-block.ia`, law('fallback-block', 'blocking', planOnly));
  put(
    root,
    `${records}/fallback-steps.ia`,
    playbook('fallback-steps', `${applying}${planOnly}`, cell('plan', 'authored plan.')),
  );
  put(
    root,
    `${records}/category-override.ia`,
    law('category-override', 'advisory', '  activation\n    activate when category is process\n'),
  );
  const contradicted = { identity: category, word: 'law', detail: 'category is process, request is rule' };
  const db = database(root),
    within = db.resolveScope().token;
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  /** Each identity's occurrence at a phase, as the scope bound to that phase admits it (db D07, graph G04). */
  const atPhase = (phase: 'plan' | 'act', identity: string) =>
    db.snapshot({ within: db.resolveScope({ within, phase }).token }).records.find((r) => r.identity === identity)!;
  expect([advice, block, steps].map((identity) => atPhase('act', identity).band)).toEqual([90, 90, 90]);
  expect([advice, block, steps].map((identity) => atPhase('plan', identity).band)).toEqual([100, 100, 100]);
  const loadedAs = (body: PositionBody, identity: string) =>
    body.loaded.find((entry): entry is LoadedRecord => 'identity' in entry && entry.identity === identity);
  const key = { shape: 'governance', depth: 1, budget: 16 } as const;
  // At plan the overrides hold: the advisory one loads, the blocking one is reserved, and the plan cell is delivered.
  const plan = bodyOf(db, within, { ...key, phase: 'plan' });
  expect(loadedAs(plan, advice)).toMatchObject({ band: 100, digest: atPhase('plan', advice).digest });
  expect(plan.rules.find((rule) => rule.identity === block)).toMatchObject({ band: 100 });
  expect(plan.appliesByWord.find((entry) => entry.identity === steps)).toMatchObject({ band: 100 });
  expect(plan.cells).toContainEqual({ playbook: steps, address: `${steps}#plan/Inference`, text: 'authored plan.' });
  expect(plan.omittedRules).toEqual([contradicted]);
  // At act they do not, and the adopted occurrences are delivered: the law the override made blocking is advisory
  // there, so it loads rather than being reserved.
  const act = bodyOf(db, within, { ...key, phase: 'act' });
  expect(act.omittedRules).toEqual([contradicted]);
  expect(loadedAs(act, advice)).toMatchObject({ band: 90, digest: atPhase('act', advice).digest });
  expect(loadedAs(act, block)).toMatchObject({ band: 90, digest: atPhase('act', block).digest });
  expect(ids(act.rules)).not.toContain(block);
  expect(act.appliesByWord.find((entry) => entry.identity === steps)).toMatchObject({ band: 90 });
  expect(act.cells).toContainEqual({ playbook: steps, address: `${steps}#act/Inference`, text: 'adopted act.' });
  // `ia context` at the same coordinate delivers those same occurrences.
  const got = context(
    db,
    { within, text: '', coordinate: { shape: 'governance', phase: 'act', primitive: 'Inference' } },
    { tokens: 1_000_000, records: 1_000 },
  );
  if (!got.ok) throw new Error(got.message);
  const included = got.packet.included;
  expect(included.find((entry) => entry.identity === advice)).toMatchObject({ band: 90, severity: 'advisory' });
  expect(included.find((entry) => entry.identity === block)).toMatchObject({ band: 90, severity: 'advisory' });
  expect(included.find((entry) => entry.identity === steps)).toMatchObject({ band: 90, text: 'adopted act.' });
  // The category override is the record there too, so neither falls back to the record it overrides: both leave it out.
  expect(included.some((entry) => entry.identity === category)).toBe(false);
  expect(got.packet.omitted).toContainEqual({ address: category, reason: 'disqualified', detail: contradicted.detail });
  expect(ids(act.loaded)).not.toContain(category);
});

/** `ia context` at a governance coordinate through `within`, the packet or the refusal's message thrown. */
const governanceContext = (db: Handle, within: string, phase: 'plan' | 'act') => {
  const got = context(
    db,
    { within, text: '', coordinate: { shape: 'governance', phase, primitive: 'Inference' } },
    { tokens: 1_000_000, records: 1_000 },
  );
  if (!got.ok) throw new Error(got.message);
  return got.packet;
};

// #325: delivery reads the view `ia context` reads at the key's phase whatever the token's own phase. A token issued at
// act holds the adopted law (band 90), which its plan-only blocking override cannot shadow there; a key at plan read
// through that token delivers the override (band 100), reserved as blocking, as `ia context` does through it.
it("delivers the key's phase occurrence through a token bound to another phase", () => {
  const guard = 'governance-system/governance/law/phase-guard';
  const root = freshInit(undefined, { [`${records}/phase-guard.ia`]: law('phase-guard', 'advisory') });
  put(
    root,
    `${records}/phase-guard.ia`,
    law('phase-guard', 'blocking', '  activation\n    activate when phase is plan\n'),
  );
  const db = database(root),
    act = db.resolveScope({ phase: 'act' }).token;
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  // The token's own view holds the adopted occurrence.
  expect(db.snapshot({ within: act }).records.find((r) => r.identity === guard)?.band).toBe(90);
  const body = bodyOf(db, act, { seat: governanceSystem, shape: 'governance', phase: 'plan' });
  expect(body.rules.find((rule) => rule.identity === guard)).toMatchObject({ band: 100 });
  expect(ids(body.loaded)).not.toContain(guard);
  expect(body.omittedRules).toEqual([]);
  expect(governanceContext(db, act, 'plan').included.find((entry) => entry.identity === guard)).toMatchObject({
    band: 100,
    severity: 'blocking',
  });
});

// #325: a delivered record passes admission in the view `ia context` reads at the key's phase. With governance-system's
// steward activating at plan alone, that system's records are not admitted at act, where `ia context` delivers none of
// them; so a body at act from the whole-workspace token delivers none either, and `omittedRules` says why. At plan they
// are delivered as before.
it("delivers only what the key's phase view admits: a system whose steward cannot hold there delivers nothing", () => {
  const root = workspace(),
    steward = '.ia/src/systems/governance-system/steward.ia',
    convention = 'governance-system/governance/convention/sample-convention',
    principle = 'governance-system/governance/principle/sample-principle';
  put(root, steward, `${readFileSync(resolve(root, steward), 'utf8')}  activation\n    activate when phase is plan\n`);
  const db = database(root),
    within = db.resolveScope().token;
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const at = (phase: 'plan' | 'act') => bodyOf(db, within, { seat: governanceSystem, shape: 'governance', phase });
  const plan = at('plan');
  expect(ids(plan.rules)).toEqual([lawId]);
  expect(ids(plan.loaded)).toEqual(expect.arrayContaining([convention, principle]));
  expect(plan.omittedRules).toEqual([]);
  const act = at('act');
  expect(act.rules).toEqual([]);
  expect(act.loaded.some((entry) => 'identity' in entry && entry.identity.startsWith('governance-system/'))).toBe(
    false,
  );
  expect(act.omittedRules).toEqual([
    { identity: convention, word: 'convention', detail: 'not admitted at phase act' },
    { identity: lawId, word: 'law', detail: 'not admitted at phase act' },
    { identity: principle, word: 'principle', detail: 'not admitted at phase act' },
  ]);
  expect(
    governanceContext(db, within, 'act').included.some((entry) => entry.identity.startsWith('governance-system/')),
  ).toBe(false);
});

// #325: a delivered record also ranks as the key's phase view holds it. Its priming reads the rows of the occurrence
// delivered at that phase, so an override that cannot hold there primes nothing: at act, a plan-only override's
// `governs` row does not lift the adopted record it falls back to above a rival, whatever the token's own phase.
it("ranks a delivered record by its rows at the key's phase, through any token", () => {
  const rival = 'governance-system/governance/law/a-rival',
    fallback = 'governance-system/governance/law/z-fallback';
  const root = freshInit(undefined, {
    [`${records}/a-rival.ia`]: law('a-rival', 'advisory'),
    [`${records}/z-fallback.ia`]: law('z-fallback', 'advisory'),
  });
  put(
    root,
    `${records}/z-fallback.ia`,
    law(
      'z-fallback',
      'advisory',
      '  activation\n    activate when phase is plan\n  relationships\n    governs @law sample-rule\n',
    ),
  );
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const key = { seat: governanceSystem, shape: 'governance', depth: 0, budget: 1, word: 'law' } as const;
  // At act both laws are adopted, unconditional and unprimed, so the budget's one slot goes to the first by identity.
  for (const within of [db.resolveScope().token, db.resolveScope({ phase: 'act' }).token]) {
    const act = bodyOf(db, within, { ...key, phase: 'act' });
    expect(ids(act.loaded)).toEqual([governanceSystem, rival]);
    expect(act.pointers.find((pointer) => pointer.identity === fallback)).toBeDefined();
  }
  // At plan the override holds, and its `governs` row ranks it first.
  expect(ids(bodyOf(db, db.resolveScope().token, { ...key, phase: 'plan' }).loaded)).toEqual([
    governanceSystem,
    fallback,
  ]);
});

// #325, from the review of #359: a token bound to another phase than the key's is read at the key's phase throughout,
// as #359 read delivery. A blocking law that activates at act alone is no record of the view a token bound to plan
// reads, yet a key at act read through that token reserves it, as `ia context` delivers it through the same token, and
// the body is the one a token bound to act gives. A key at plan reads the plan view through either token, which holds
// no such law, while the whole-workspace token names it as left out by its own activation.
it("reserves a blocking rule the key's phase admits through a token bound to another phase", () => {
  const actOnly = 'governance-system/governance/law/act-only';
  const root = workspace();
  put(root, `${records}/act-only.ia`, law('act-only', 'blocking', '  activation\n    activate when phase is act\n'));
  const db = database(root),
    whole = db.resolveScope().token,
    plan = db.resolveScope({ phase: 'plan' }).token,
    act = db.resolveScope({ phase: 'act' }).token;
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  // The view the plan token reads does not hold the law.
  expect(db.snapshot({ within: plan }).records.some((r) => r.identity === actOnly)).toBe(false);
  const key = { seat: governanceSystem, shape: 'governance' } as const;
  const atAct = bodyOf(db, plan, { ...key, phase: 'act' });
  expect(ids(atAct.rules)).toEqual([lawId, actOnly]);
  expect(atAct.omittedRules).toEqual([]);
  expect(JSON.stringify(atAct)).toBe(JSON.stringify(bodyOf(db, act, { ...key, phase: 'act' })));
  expect(governanceContext(db, plan, 'act').included.find((entry) => entry.identity === actOnly)).toMatchObject({
    severity: 'blocking',
  });
  expect(JSON.stringify(bodyOf(db, act, { ...key, phase: 'plan' }))).toBe(
    JSON.stringify(bodyOf(db, plan, { ...key, phase: 'plan' })),
  );
  expect(bodyOf(db, whole, { ...key, phase: 'plan' }).omittedRules).toEqual([
    { identity: actOnly, word: 'law', detail: 'phase is act, request is plan' },
  ]);
});

// #325, from the review of #359: so a token's own phase changes nothing. Through a token bound to any phase, a key's
// body, or its refusal, is the one a token of the same boundary bound to the key's phase gives, byte for byte: for K0's
// form at each phase, a @system seat under the governance and context shapes, the sequence shape at depth 2, a location
// claimed by a blocking law that activates at act alone, and a record seat only act admits, through the whole boundary
// and through one narrowed to fewer identities. The location's claimant is composition at act alone.
it("gives through a token bound to any phase the body of one bound to the key's phase", () => {
  const actOnly = 'governance-system/governance/law/act-only',
    guard = 'governance-system/governance/law/billing-guard',
    principle = 'governance-system/governance/principle/sample-principle',
    claimed = 'src/billing/invoice.ts';
  const root = workspace();
  put(root, `${records}/act-only.ia`, law('act-only', 'blocking', '  activation\n    activate when phase is act\n'));
  put(
    root,
    `${records}/advisory-plan.ia`,
    law('advisory-plan', 'advisory', '  activation\n    activate when phase is plan\n'),
  );
  put(
    root,
    `${records}/billing-guard.ia`,
    law(
      'billing-guard',
      'blocking',
      '  subject\n    covers ["src/billing/**"]\n  activation\n    activate when phase is act\n',
    ),
  );
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const fewer = db
    .records()
    .map((r) => r.identity)
    .filter((identity) => identity !== principle);
  const boundaries = [
    new Map(PHASES.map((phase) => [phase, db.resolveScope({ phase }).token])),
    new Map(PHASES.map((phase) => [phase, db.resolveScope({ identities: fewer, phase }).token])),
  ];
  const outcome = (within: string, partial: Partial<ScopeKey>): string => {
    try {
      return JSON.stringify(bodyOf(db, within, partial));
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
      return JSON.stringify({ code: error.code, message: error.message, next: error.next });
    }
  };
  const forms: readonly Partial<ScopeKey>[] = [
    { shape: K0.shape, depth: K0.depth, budget: K0.budget },
    { seat: governanceSystem, shape: 'governance' },
    { seat: governanceSystem, shape: 'context', depth: 2 },
    { shape: 'sequence', depth: 2 },
    { seat: { path: claimed }, shape: 'governance' },
    { seat: actOnly, shape: 'governance' },
  ];
  for (const tokens of boundaries)
    for (const phase of PHASES)
      for (const form of forms) {
        const expected = outcome(tokens.get(phase)!, { ...form, phase });
        for (const within of tokens.values()) expect(outcome(within, { ...form, phase })).toBe(expected);
      }
  // K0 itself, whose phase is orient, through every token bound to a phase.
  const k0 = outcome(boundaries[0]!.get('orient')!, {});
  for (const within of boundaries[0]!.values()) expect(outcome(within, {})).toBe(k0);
  // The record seat only act admits is a seat at act alone, whatever phase the token is bound to.
  for (const within of boundaries[0]!.values()) {
    const refused = JSON.parse(outcome(within, { seat: actOnly, shape: 'governance', phase: 'plan' }));
    expect(refused).toMatchObject({ code: 'IA-RUNTIME-REQUEST-INVALID', next: 'ia position' });
    expect(refused.message).toContain(`Scope key seat '${actOnly}' is not an admitted record in this scope`);
    expect(JSON.parse(outcome(within, { seat: actOnly, shape: 'governance', phase: 'act' })).seat).toEqual({
      kind: 'record',
      identity: actOnly,
    });
  }
  const plan = boundaries[0]!.get('plan')!,
    at = (phase: Phase) => bodyOf(db, plan, { seat: { path: claimed }, shape: 'governance', phase });
  expect(ids(at('act').rules)).toContain(guard);
  expect(ids(at('plan').rules)).not.toContain(guard);
});

// #325, from the review of #359: through a token bound to another phase, a location's claimants are the occurrences in
// force at the key's phase, the ones delivery delivers. An adopted law claims src/billing, and its authored override,
// which activates at plan alone, claims src/finance instead: at act, through a token bound to plan as through one bound
// to act, the billing path reserves the adopted law by its own claim and the finance path reserves nothing.
it("reads a location's claimants at the key's phase through a token bound to another phase", () => {
  const guard = 'governance-system/governance/law/billing-guard',
    file = `${records}/billing-guard.ia`;
  const root = freshInit(undefined, {
    [file]: law('billing-guard', 'blocking', '  subject\n    covers ["src/billing/**"]\n'),
  });
  put(
    root,
    file,
    law(
      'billing-guard',
      'blocking',
      '  subject\n    covers ["src/finance/**"]\n  activation\n    activate when phase is plan\n',
    ),
  );
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  for (const within of [db.resolveScope({ phase: 'plan' }).token, db.resolveScope({ phase: 'act' }).token]) {
    const at = (path: string) =>
      bodyOf(db, within, { seat: { path }, shape: 'governance', phase: 'act', depth: 0, budget: 0 });
    expect(at('src/billing/a.ts').rules).toEqual([
      expect.objectContaining({
        identity: guard,
        band: 90,
        via: { by: 'claim', matches: [{ field: 'subject.covers', selection: 'src/billing/**' }] },
      }),
    ]);
    expect(ids(at('src/finance/a.ts').rules)).not.toContain(guard);
  }
});

// #325, from the review of #359: the child a token bound to another phase is read through is bound to the key's phase,
// not to none. Under a narrowed root, an authored override that holds at plan alone lies outside the parent's boundary,
// so at no phase and at plan it hides the adopted law it overrides, which act admits. A key at act reserves that law,
// and resolves it as a seat, through the root's token bound to act, as before, and through the one bound to plan, as
// `ia context` delivers it through that token.
it("reads a token bound to another phase at the key's phase, not at none, under a narrowed root", () => {
  const overlay = `${records}/overlay.ia`;
  const root = workspace();
  put(root, overlay, law('sample-rule', 'blocking', '  activation\n    activate when phase is plan\n'));
  const db = database(root, {
    locations: {
      [lawPath]: { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' },
      [overlay]: { placement: { kind: 'authored', band: 100, reach: 'team' }, provenance: 'workspace' },
    },
  });
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const parent = db.resolveScope({ identities: [lawId, governanceSystem], phase: 'act' }).token,
    team = (phase: Phase) => db.resolveScope({ within: parent, root: 'team', phase }).token,
    holds = (within: string) => db.records({ within }).some((r) => r.identity === lawId);
  expect(holds(team('act'))).toBe(true);
  expect(holds(team('plan'))).toBe(false);
  expect(holds(db.resolveScope({ within: team('act'), phase: null }).token)).toBe(false);
  const key = { seat: governanceSystem, shape: 'governance', phase: 'act' } as const;
  for (const within of [team('act'), team('plan')]) {
    expect(ids(bodyOf(db, within, key).rules)).toEqual([lawId]);
    expect(bodyOf(db, within, { ...key, seat: lawId }).seat).toEqual({ kind: 'record', identity: lawId });
  }
  expect(governanceContext(db, team('plan'), 'act').included.some((entry) => entry.identity === lawId)).toBe(true);
});

// #325, from the review of #359: db D08c counts on an operation issuing at most one scope, and position issues only the
// one its reads need: through a token bound to another phase, the child bound to the key's phase that resolution, the
// walk and delivery all read; through one bound to the key's phase, none; through one bound to no phase, the delivery
// view, as before.
it('issues at most one scope per position, whatever phase its token is bound to', () => {
  const db = database(workspace()),
    tokens = {
      none: db.resolveScope().token,
      plan: db.resolveScope({ phase: 'plan' }).token,
      act: db.resolveScope({ phase: 'act' }).token,
    };
  const issued = (
    within: string,
    key: Partial<ScopeKey> = { seat: governanceSystem, shape: 'governance', phase: 'act' },
  ): readonly (string | null)[] => {
    const spy = vi.spyOn(Object.getPrototypeOf(db), 'resolveScope');
    try {
      position(db, within, key);
      return spy.mock.calls.map(([options]) => (options as { phase?: string | null }).phase ?? null);
    } finally {
      spy.mockRestore();
    }
  };
  expect(issued(tokens.none)).toEqual(['act']);
  expect(issued(tokens.plan)).toEqual(['act']);
  expect(issued(tokens.act)).toEqual([]);
  // #386: a location's claimants are read through that same view, so a location key costs no other scope.
  const location = { seat: { path: 'src/billing/a.ts' }, shape: 'governance', phase: 'act' } as const;
  expect(issued(tokens.none, location)).toEqual(['act']);
  expect(issued(tokens.plan, location)).toEqual(['act']);
  expect(issued(tokens.act, location)).toEqual([]);
});

// #387: a snapshot walks every record of its view, so a position reads one for each view it uses and none to learn its
// token's phase: the walk's, which is delivery's too through a token bound to a phase, and delivery's own through one
// bound to none, over the whole boundary and over one narrowed to two records alike.
it('reads one snapshot of each view a position uses, whatever phase its token is bound to', () => {
  const db = database(workspace()),
    identities = [governanceSystem, lawId],
    snapshots = (within: string, seat: NonNullable<ScopeKey['seat']>): number => {
      const read = vi.spyOn(Object.getPrototypeOf(db), 'snapshot');
      try {
        position(db, within, { seat, shape: 'governance', phase: 'act' });
        return read.mock.calls.length;
      } finally {
        read.mockRestore();
      }
    };
  for (const seat of [governanceSystem, { path: 'src/billing/a.ts' }])
    for (const boundary of [{}, { identities }])
      expect(
        [{}, ...PHASES.map((phase) => ({ phase }))].map((bound) =>
          snapshots(db.resolveScope({ ...bound, ...boundary }).token, seat),
        ),
      ).toEqual([2, ...PHASES.map(() => 1)]);
});

// #386: through a token bound to no phase, the one `ia position` passes and a Door's initial scope, a location's
// claimants are the occurrences in force at the key's phase too, the ones delivery delivers, as position gives them. An adopted law claims
// src/billing, and its authored override, which activates at plan alone, claims src/finance instead: at act the billing
// path reserves the adopted law by its own claim and the finance path reserves nothing, and at plan the reverse, the
// override reserved by its claim. Through the whole-workspace token and through one narrowed to every identity.
it("reads a location's claimants at the key's phase through a token bound to no phase", () => {
  const guard = 'governance-system/governance/law/billing-guard',
    file = `${records}/billing-guard.ia`;
  const root = freshInit(undefined, {
    [file]: law('billing-guard', 'blocking', '  subject\n    covers ["src/billing/**"]\n'),
  });
  put(
    root,
    file,
    law(
      'billing-guard',
      'blocking',
      '  subject\n    covers ["src/finance/**"]\n  activation\n    activate when phase is plan\n',
    ),
  );
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const every = db.records().map((r) => r.identity);
  for (const within of [db.resolveScope().token, db.resolveScope({ identities: every }).token]) {
    const at = (path: string, phase: Phase) => {
      const key = { seat: { path }, shape: 'governance', phase, depth: 0, budget: 0 } as const,
        body = bodyOf(db, within, key);
      expect(JSON.stringify(position(db, within, key).body)).toBe(JSON.stringify(body));
      return body;
    };
    expect(at('src/billing/a.ts', 'act').rules).toEqual([
      expect.objectContaining({
        identity: guard,
        band: 90,
        via: { by: 'claim', matches: [{ field: 'subject.covers', selection: 'src/billing/**' }] },
      }),
    ]);
    expect(ids(at('src/finance/a.ts', 'act').rules)).not.toContain(guard);
    expect(at('src/finance/a.ts', 'plan').rules).toEqual([
      expect.objectContaining({
        identity: guard,
        band: 100,
        via: { by: 'claim', matches: [{ field: 'subject.covers', selection: 'src/finance/**' }] },
      }),
    ]);
    expect(ids(at('src/billing/a.ts', 'plan').rules)).not.toContain(guard);
  }
});

// #386, from its review: a record at runtime placement (band 0) claims nothing (R15), at the key's phase as anywhere.
// A runtime occurrence of a law claims rtonly/** while its authored occurrence, which holds at plan alone, claims
// author/**: at act, through a token bound to no phase, rtonly/a.ts is claimed by nothing, and author/a.ts names the
// authored law as left out by its own activation, as before.
it('takes no claim from a record at runtime placement through a token bound to no phase', () => {
  const overlay = `${records}/overlay.ia`;
  const root = workspace();
  put(root, lawPath, law('sample-rule', 'blocking', '  subject\n    covers ["rtonly/**"]\n'));
  put(
    root,
    overlay,
    law(
      'sample-rule',
      'blocking',
      '  subject\n    covers ["author/**"]\n  activation\n    activate when phase is plan\n',
    ),
  );
  const db = database(root, {
    locations: {
      [lawPath]: { placement: { kind: 'runtime', band: 0, reach: '' }, provenance: 'runtime' },
      [overlay]: { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' },
    },
  });
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const within = db.resolveScope({ identities: [lawId] }).token,
    at = (path: string) =>
      position(db, within, { seat: { path }, shape: 'governance', phase: 'act', depth: 0, budget: 0 });
  const runtimeOnly = at('rtonly/a.ts').body;
  expect(runtimeOnly.rules).toEqual([]);
  expect(runtimeOnly.omittedRules).toEqual([]);
  expect(runtimeOnly.counts.composition).toBe(0);
  expect(at('author/a.ts').body.omittedRules).toEqual([
    { identity: lawId, word: 'law', detail: 'phase is plan, request is act' },
  ]);
});

// #386: the rows a body follows through a token bound to no phase are those in force at the key's phase. `route` and
// `gate` are adopted laws in force at every phase but plan, where an authored override with other rows holds instead.
// `plan-only` and `plan-too` hold at plan alone. `past` is a blocking law `plan-only` governs, in force at every phase.
const lawAt = (name: string) => `governance-system/governance/law/${name}`,
  lawFile = (name: string) => `${records}/${name}.ia`,
  planOnly = '  activation\n    activate when phase is plan\n',
  rowsText = (...rows: string[]) => `  relationships\n${rows.map((row) => `    ${row}\n`).join('')}`;
/** That corpus, without the overrides of `route` and `gate` when `overridden` is false: what holds at act is the same. */
const routed = (overridden = true): Handle => {
  const adopted = (name: string, severity: string, ...rows: string[]) => [
    lawFile(name),
    law(name, severity, rows.length === 0 ? '' : rowsText(...rows)),
  ];
  const root = freshInit(
    undefined,
    Object.fromEntries([
      adopted(
        'route',
        'advisory',
        'governs @law held',
        'governs @law plan-only',
        'requires @law held-pointer',
        'cites @law plan-too',
      ),
      adopted(
        'gate',
        'advisory',
        'governs @law held when severity is blocking',
        'governs @law plan-too when severity is blocking',
        'governs @law plan-only when severity is advisory',
        'governed-by @law plan-only when severity is advisory',
      ),
      ...['held', 'held-pointer', 'planned', 'planned-pointer'].map((name) => adopted(name, 'advisory')),
      adopted('past', 'blocking'),
    ]),
  );
  const atPlan = (name: string, severity: string, ...rows: string[]) =>
    put(root, lawFile(name), law(name, severity, `${planOnly}${rowsText(...rows)}`));
  atPlan('plan-only', 'advisory', 'governs @law past', 'governed-by @law route');
  atPlan('plan-too', 'advisory', 'cites @law past');
  if (overridden) {
    atPlan('route', 'advisory', 'governs @law planned', 'governs @law plan-too', 'requires @law planned-pointer');
    atPlan('gate', 'blocking', 'governs @law planned');
  }
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  return db;
};
/** The two tokens bound to no phase: the one `ia position` passes, and one narrowed to every identity. */
const unphased = (db: Handle): readonly string[] => [
  db.resolveScope().token,
  db.resolveScope({ identities: db.records().map((r) => r.identity) }).token,
];
const leftOut = (name: string) => ({ identity: lawAt(name), word: 'law', detail: 'phase is plan, request is act' });

it("follows the rows in force at the key's phase through a token bound to no phase", () => {
  const db = routed(),
    key = { seat: lawAt('route'), shape: 'governance', depth: 1, budget: 16 } as const;
  for (const within of unphased(db)) {
    const act = bodyOf(db, within, { ...key, phase: 'act' }),
      plan = bodyOf(db, within, { ...key, phase: 'plan' });
    // At act the override's rows, which hold at plan alone, load, name and point to nothing.
    expect(ids(act.loaded)).toEqual([lawAt('route'), lawAt('held')]);
    expect(act.loaded[1]).toMatchObject({
      hop: 1,
      via: { by: 'row', from: lawAt('route'), predicate: 'govern', spelling: 'governs', declaredBy: 'source' },
    });
    expect(act.omittedRules).toEqual([leftOut('plan-only')]);
    expect(ids(act.pointers)).toEqual([lawAt('plan-too'), lawAt('held-pointer')]);
    expect(ids(plan.loaded)).toEqual([lawAt('route'), lawAt('plan-only'), lawAt('plan-too'), lawAt('planned')]);
    expect(ids(plan.pointers)).toEqual([lawAt('past'), lawAt('planned-pointer')]);
    // At plan every record holds, so the body follows what a token bound to plan does.
    const bound = bodyOf(db, db.resolveScope({ phase: 'plan' }).token, { ...key, phase: 'plan' });
    expect([plan.loaded, plan.pointers, plan.counts]).toEqual([bound.loaded, bound.pointers, bound.counts]);
    // The frontier is the next hop of the same walk: `held` and `plan-only` at act.
    expect(bodyOf(db, within, { ...key, phase: 'act', depth: 0 }).counts.frontier).toBe(2);
  }
});

// The view of the key's phase prunes a row to a record that phase does not hold (db D09), and the walk passes through
// such a record for `omittedRules` to name it (R15), so the row is read from the occurrence in force that states it.
it("walks through a record the key's phase leaves out by the rows in force, from either end", () => {
  const db = routed(),
    key = { shape: 'governance', phase: 'act', budget: 16 } as const,
    row = { by: 'row', from: lawAt('plan-only'), predicate: 'govern' } as const;
  for (const within of unphased(db)) {
    const on = bodyOf(db, within, { ...key, seat: lawAt('route'), depth: 2 });
    expect(on.omittedRules).toEqual([leftOut('plan-only')]);
    expect(on.rules).toEqual([expect.objectContaining({ identity: lawAt('past'), hop: 2 })]);
    expect(ids(on.loaded)).toEqual([lawAt('route'), lawAt('held'), lawAt('gate')]);
    // Back from it: `route` by `plan-only`'s own row, and `gate` by the row the advisory law in force there states.
    const back = bodyOf(db, within, { ...key, seat: lawAt('plan-only'), depth: 1 });
    expect(back.loaded.slice(1)).toEqual([
      expect.objectContaining({
        identity: lawAt('route'),
        band: 90,
        via: { ...row, spelling: 'governed-by', declaredBy: 'target' },
      }),
      expect.objectContaining({
        identity: lawAt('gate'),
        band: 90,
        via: { ...row, spelling: 'govern', declaredBy: 'target' },
      }),
    ]);
  }
});

// Here each overridden law is in force, as adopted, at every phase but plan, so at those phases its override changes
// nothing the walk reaches: every section is the one the same corpus gives without it, but for the seat's own entry and
// the band a pointer reports, which are the token's.
it('reaches at a phase what it reaches without the overrides that do not hold there', () => {
  const overridden = routed(),
    plain = routed(false),
    tokens = unphased(plain);
  const reached = (db: Handle, within: string, key: Partial<ScopeKey>) => {
    const { revision: _, loaded, pointers, ...rest } = bodyOf(db, within, key);
    return {
      ...rest,
      loaded: loaded.slice(1),
      pointers: pointers.map(({ identity, hop, via }) => ({ identity, hop, via })).sort((a, b) => order(a, b)),
    };
  };
  const order = (a: { identity: string }, b: { identity: string }) => (a.identity < b.identity ? -1 : 1);
  const seats = ['route', 'gate', 'held', 'planned', 'past', 'plan-only', 'plan-too'].map(lawAt);
  for (const [index, within] of unphased(overridden).entries())
    for (const phase of PHASES.filter((at) => at !== 'plan'))
      for (const shape of ['governance', 'context', 'sequence'] as const)
        for (const seat of seats)
          for (const depth of [0, 1, 2]) {
            const key = { seat, shape, phase, depth, budget: 3 };
            expect(reached(overridden, within, key), JSON.stringify(key)).toEqual(reached(plain, tokens[index]!, key));
          }
});

/** Every record a body names: its entries, and the records those entries were reached from. */
const named = (body: PositionBody): readonly string[] => [
  ...new Set(
    [...JSON.stringify(body).matchAll(/"([a-z-]+(?:\/[a-z-]+){2}\/[a-z0-9-]+)"/g)].map(([, identity]) => identity!),
  ),
];
// Two copies of `tied` in one band tie while both may hold, so the token's view holds neither, though at every phase but
// plan the copy without a condition holds alone. A row in force to it leads nowhere: the body composes only records its
// token's view holds, and a token bound to the phase follows the row. Nor is `tied` reached back from `gone`, which act
// leaves out and the walk passes through, or `placed` reached at all, at runtime placement. The override of `over` makes
// the phase's rows read.
it("follows no row to a record the token's view does not hold, though the key's phase may hold it", () => {
  const placed = '.ia/src/runtime/placed.ia';
  const root = freshInit(undefined, {
    [lawFile('over')]: law(
      'over',
      'advisory',
      rowsText('governs @law tied', 'requires @law tied', 'governs @law gone', 'governs @law placed'),
    ),
  });
  put(root, lawFile('over'), law('over', 'advisory', planOnly));
  put(root, lawFile('tied'), law('tied', 'blocking', rowsText('governs @law gone')));
  put(root, lawFile('tied-at-plan'), law('tied', 'blocking', planOnly));
  put(root, lawFile('gone'), law('gone', 'advisory', planOnly));
  put(root, placed, law('placed', 'blocking'));
  const db = database(root, {
      locations: { [placed]: { placement: { kind: 'runtime', band: 0, reach: '' }, provenance: 'runtime' } },
    }),
    key = { shape: 'governance', phase: 'act', depth: 2, budget: 16 } as const;
  // Admission reports each copy.
  expect(db.report.findings.filter((f) => f.severity === 'error').map((f) => f.code)).toEqual([
    'IA-GRAPH-IDENTITY-TIE',
    'IA-GRAPH-IDENTITY-TIE',
  ]);
  for (const within of unphased(db)) {
    const body = bodyOf(db, within, { ...key, seat: lawAt('over') });
    for (const absent of ['tied', 'placed']) expect(named(body)).not.toContain(lawAt(absent));
    expect(body.omittedRules).toEqual([leftOut('gone')]);
    expect(body.counts).toMatchObject({ rules: 0, frontier: 0 });
  }
  const bound = bodyOf(db, db.resolveScope({ phase: 'act' }).token, { ...key, seat: lawAt('over') });
  expect(bound.rules).toEqual([expect.objectContaining({ identity: lawAt('tied'), hop: 1 })]);
});

/** Adopted laws and the authored ones beside or over them, each by name with the blocks it adds, advisory but for `rule`. */
const layered = (
  adopted: Readonly<Record<string, string>>,
  authored: Readonly<Record<string, string>>,
  rule?: string,
): Handle => {
  const files = (laws: Readonly<Record<string, string>>) =>
    Object.entries(laws).map(
      ([name, more]) => [lawFile(name), law(name, name === rule ? 'blocking' : 'advisory', more)] as const,
    );
  const root = freshInit(undefined, Object.fromEntries(files(adopted)));
  for (const [path, text] of files(authored)) put(root, path, text);
  return database(root);
};

// The occurrence in force states the row itself, but no view holds one admission refuses. With `ending` overridden at
// plan, admission reads its no-phase winner and reports nothing.
it('follows no row that admission refuses between two records in force', () => {
  const adopted = { ending: rowsText('supersedes @law ended'), ended: '' },
    db = layered(adopted, { ending: planOnly });
  expect(layered(adopted, {}).report.findings.map((f) => f.code)).toContain('IA-GRAPH-EDGE-UNCONSENTED');
  for (const within of unphased(db)) {
    const body = bodyOf(db, within, { seat: lawAt('ending'), shape: 'sequence', phase: 'act', depth: 1, budget: 16 });
    expect(ids(body.loaded)).toEqual([lawAt('ending')]);
    expect(named(body)).not.toContain(lawAt('ended'));
  }
});

// Consent is the word owners' decision, whichever phase holds each end. `stating` is in force at act, where its override
// at plan hides it from the token's view, and `gone` holds at plan alone, so no view holds both ends of the row between
// them. One admission would refuse leads the walk neither to `gone` nor on to the blocking law behind it, and points to
// neither end at any shape; one it admits does.
it.each([
  ['governs', 'governance', true],
  ['governed-by', 'governance', true],
  ['supersedes', 'sequence', false],
  ['superseded-by', 'sequence', false],
] as const)(
  "reads a row to a record the key's phase leaves out only by consent: %s, shape %s, consented %s",
  (verb, shape, consented) => {
    const stating = { stating: rowsText(`${verb} @law gone`), past: '' },
      gone = { gone: `${planOnly}${rowsText('governs @law past', 'requires @law past')}` },
      db = layered(stating, { ...gone, stating: planOnly }, 'past');
    // Without the override one view holds both ends, and admission reports the row it refuses.
    expect(layered(stating, gone).report.findings.some((f) => f.code === 'IA-GRAPH-EDGE-UNCONSENTED')).toBe(!consented);
    for (const within of unphased(db)) {
      const from = bodyOf(db, within, { seat: lawAt('stating'), shape, phase: 'act', depth: 2, budget: 16 });
      expect(from.rules.map(({ identity, hop }) => [identity, hop])).toEqual(consented ? [[lawAt('past'), 2]] : []);
      expect(from.omittedRules).toEqual(consented ? [leftOut('gone')] : []);
      for (const any of SHAPES)
        for (const [seat, far] of [
          ['stating', 'gone'],
          ['gone', 'stating'],
        ] as const) {
          const body = bodyOf(db, within, { seat: lawAt(seat), shape: any, phase: 'act', depth: 1, budget: 16 });
          expect(named(body).includes(lawAt(far)), `${seat} at ${any}`).toBe(consented);
        }
    }
  },
);

// `primed` is primed by its one governing row, to a law act leaves out. The seat in force states two rows to `plain`,
// and the pointer names the first in graph G06b's order, not in the order they are written.
it("orders pointers by the rows in force, one to a record the key's phase leaves out among them", () => {
  const db = layered(
    {
      index: rowsText('requires @law plain', 'cites @law plain', 'cites @law primed'),
      plain: '',
      primed: rowsText('governs @law gone'),
    },
    { index: planOnly, gone: planOnly },
  );
  for (const within of unphased(db))
    expect(
      bodyOf(db, within, { seat: lawAt('index'), shape: 'governance', phase: 'act', depth: 0, budget: 16 }).pointers,
    ).toMatchObject([
      { identity: lawAt('primed'), via: { predicate: 'cite' } },
      { identity: lawAt('plain'), via: { predicate: 'cite' } },
    ]);
});

// Only edge rows move to the key's phase. The mandate in force at act binds one agent and its override at plan another,
// which is the one the token's view names, at every phase.
it("keeps the field references of the token's own occurrence", () => {
  const file = '.ia/src/systems/agent-system/records/bound.ia',
    seat = 'agent-system/policy/mandate/bound',
    agent = (name: string) => `agent-system/binding/agent/${name}`,
    mandate = (participant: string, more = '') =>
      `#! ia 1.0\n@mandate bound\n  meaning\n    says "Fixture mandate."\n    answers "Whom does it bind?"\n  governance\n    requires "Fixture statement."\n  authority\n    participant @agent ${participant}\n    moves [Observation]\n${more}`;
  const root = freshInit(undefined, { [file]: mandate('session-steward') });
  put(root, file, mandate('governance-steward', planOnly));
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  for (const within of unphased(db)) {
    const body = bodyOf(db, within, { seat, shape: 'execution', phase: 'act', depth: 0, budget: 16 });
    expect(ids(body.loaded)).toEqual([seat, agent('governance-steward')]);
    expect(named(body)).not.toContain(agent('session-steward'));
  }
});

// The edge rows of a @system are what its `discriminators` register, each a `ground` row on the occurrence that registers
// its words, the highest band's, and a field reference on any other (graph G06a). The registry is one for every phase (db
// D07). The adopted @system is in force at every phase but plan, where its override, which registers the same words and
// lies outside its folder, hides it from the token's view.
it("follows a word's registration at every phase, whichever occurrence of its @system is in force", () => {
  const seat = 'floor/definition/system/agent-system',
    schemas = ['agent', 'mandate'].map((word) => `floor/contract/head/${word}`);
  const root = freshInit(undefined, {
      [lawFile('citing')]: law('citing', 'blocking', rowsText('cites @schema agent')),
    }),
    adopted = readFileSync(resolve(root, 'vendor/foundation/.ia/src/systems/agent-system/system.ia'), 'utf8');
  put(root, '.ia/src/agent-system.ia', `${adopted.trimEnd()}\n${planOnly}`);
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  for (const within of unphased(db))
    for (const phase of PHASES) {
      const body = bodyOf(db, within, { seat, shape: 'context', phase, depth: 2, budget: 64 });
      expect(ids(body.loaded.filter((entry) => 'hop' in entry && entry.hop === 1)), phase).toEqual(
        expect.arrayContaining(schemas),
      );
      expect(ids(body.rules), phase).toEqual([lawAt('citing')]);
      // Read from the schema's side, the same row leads back to the @system.
      const back = bodyOf(db, within, { seat: schemas[0]!, shape: 'context', phase, depth: 1, budget: 64 });
      expect(ids(back.loaded), phase).toContain(seat);
    }
});

const bounded = (name: string, ...sources: readonly string[]) =>
  `\n@workspace ${name}\n  meaning\n    says "The boundary of ${name}."\n    answers "Which root does it capture?"\n  composition\n    systems [@system governance-system]\n    sources [${(sources.length === 0 ? [`.ia/src/${name} @authored`] : sources).map((source) => JSON.stringify(source)).join(', ')}]\n`;

// An adopted record is in every workspace's closure, as the floor's are. `mid`, `worded` and the mandate `granted` are
// adopted, and an override of each, which holds at plan alone, lies under the root of `beta`, another workspace than
// `alpha`, whose law is the seat. At every phase but plan the body enters the two laws, by a row, by the word of their
// @system and by the word they apply to. A truncated `mid` is so a pointer inside the closure, which names no workspace,
// with the band of the token's own entry. The mandates stay the token's, so `granted` is none of alpha's.
it("enters a record adopted at the key's phase, though an override of it lies under another workspace's root", () => {
  const mandateAt = (name: string) => `agent-system/policy/mandate/${name}`,
    mandate = (name: string, more = '') =>
      `#! ia 1.0\n@mandate ${name}\n  meaning\n    says "Fixture mandate."\n    answers "What does it allow?"\n  governance\n    requires "Fixture statement."\n  authority\n    participant @agent governance-steward\n    moves [Observation]\n    scope [@workspace alpha]\n${more}`,
    applying = '  subject\n    subject-word law\n';
  const root = freshInit(`#! ia 1.0\n${bounded('alpha')}${bounded('beta')}`, {
    [lawFile('mid')]: law('mid', 'advisory', rowsText('governs @law behind')),
    [lawFile('behind')]: law('behind', 'blocking'),
    [lawFile('worded')]: law('worded', 'blocking', applying),
    '.ia/src/systems/agent-system/records/granted.ia': mandate('granted'),
    '.ia/src/systems/agent-system/records/kept.ia': mandate('kept'),
  });
  put(root, '.ia/src/alpha/seated.ia', law('seated', 'advisory', rowsText('governs @law mid', 'cites @schema system')));
  put(root, '.ia/src/beta/mid.ia', law('mid', 'advisory', planOnly));
  put(root, '.ia/src/beta/worded.ia', law('worded', 'blocking', `${applying}${planOnly}`));
  put(root, '.ia/src/beta/granted.ia', mandate('granted', planOnly));
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  for (const within of unphased(db))
    for (const phase of PHASES) {
      const key = { shape: 'governance', phase, depth: 2 } as const,
        body = bodyOf(db, within, { ...key, seat: lawAt('seated'), budget: 16 }),
        hops = Object.fromEntries(body.rules.map(({ identity, hop }) => [identity, hop]));
      expect(ids(body.loaded), phase).toEqual([lawAt('seated'), ...(phase === 'plan' ? [] : [lawAt('mid')])]);
      expect(hops, phase).toEqual(phase === 'plan' ? {} : { [lawAt('behind')]: 2, [lawAt('worded')]: 0 });
      expect(ids(body.mandates), phase).toEqual([mandateAt('kept')]);
      const cited = bodyOf(db, within, { ...key, shape: 'context', seat: lawAt('seated'), budget: 16 });
      expect(ids(cited.loaded), phase).toContain('floor/contract/head/system');
      const system = bodyOf(db, within, { ...key, seat: governanceSystem, budget: 16 });
      expect(ids(system.loaded).includes(lawAt('mid')), phase).toBe(phase !== 'plan');
      if (phase !== 'plan') {
        const mid = bodyOf(db, within, { ...key, seat: lawAt('seated'), budget: 0 }).pointers.find(
          (entry) => entry.identity === lawAt('mid'),
        );
        expect(mid, phase).toMatchObject({ band: 100 });
        expect(mid, phase).not.toHaveProperty('workspace');
      }
    }
});

// Where a record lives, and so which workspace holds it, comes from the occurrence in force. The records of the open mount
// `pack`, which has a workspace of its own, are its members at every phase but plan, where an override in another tree is
// in force.
describe('a record of an open mount overridden at plan alone', () => {
  const pack = `#! ia 1.0\n${bounded('pack', '.ia/src @open')}`,
    packAt = 'workspace-system/definition/workspace/pack',
    rule = { [lawFile('rule')]: law('rule', 'blocking') };
  const checked = (root: string): Handle => {
    const db = database(root);
    expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
    return db;
  };

  it('is seated in its own workspace at every other phase, with the records that live there', () => {
    // The repository's workspace, which holds the override, declares no sources, and the body notes that only where that
    // workspace holds the seat. Its mandate, as every mandate, stays the token's.
    const demo = readFileSync(packetFixture, 'utf8').replace('    sources [".ia/src @authored"]\n', '');
    const root = freshInit(demo, rule, {
      '.ia/src/workspace.ia': pack,
      '.ia/src/seated.ia': law('seated', 'advisory', rowsText('governs @law mid')),
      '.ia/src/mid.ia': law('mid', 'advisory', rowsText('governs @law rule')),
    });
    put(root, '.ia/src/seated.ia', law('seated', 'advisory', `${planOnly}${rowsText('governs @law rule')}`));
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const body = bodyOf(db, within, { seat: lawAt('seated'), shape: 'governance', phase, depth: 2, budget: 16 }),
          hops = body.rules.map(({ identity, hop }) => [identity, hop]);
        expect(ids(body.loaded), phase).toEqual([lawAt('seated'), ...(phase === 'plan' ? [] : [lawAt('mid')])]);
        expect(hops, phase).toEqual([[lawAt('rule'), phase === 'plan' ? 1 : 2]]);
        expect(ids(body.mandates), phase).toEqual(['agent-system/policy/mandate/demo-mandate']);
        const noted = body.unknowns.filter((unknown) => unknown.kind === 'sources').map((unknown) => unknown.subject);
        expect(noted, phase).toEqual(phase === 'plan' ? ['workspace-system/definition/workspace/demo'] : []);
      }
  });

  it('is a pointer from the repository at every other phase, never entered', () => {
    const root = freshInit(undefined, rule, {
      '.ia/src/workspace.ia': pack,
      '.ia/src/mid.ia': law('mid', 'advisory', rowsText('governs @law rule')),
    });
    put(root, '.ia/src/seated.ia', law('seated', 'advisory', rowsText('governs @law mid')));
    put(root, '.ia/src/mid.ia', law('mid', 'advisory', planOnly));
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const body = bodyOf(db, within, { seat: lawAt('seated'), shape: 'governance', phase, depth: 2, budget: 16 }),
          mid = body.pointers.find((entry) => entry.identity === lawAt('mid'));
        expect(body.rules, phase).toEqual([]);
        expect(ids(body.loaded), phase).toEqual([lawAt('seated'), ...(phase === 'plan' ? [lawAt('mid')] : [])]);
        expect(mid?.workspace, phase).toBe(phase === 'plan' ? undefined : packAt);
      }
  });

  // `tied` is no @workspace, so the body does not keep the closure of the token's view, which places `mid` in the
  // repository.
  it('is such a pointer through a scope that holds nothing of another law in force there', () => {
    const [whole, team] = ['.ia/src/tied.ia', '.ia/src/team/tied.ia'],
      root = freshInit(undefined, rule, { '.ia/src/workspace.ia': pack, '.ia/src/mid.ia': law('mid', 'advisory') }),
      placed = (reach: string) =>
        ({ placement: { kind: 'adopted', band: 90, reach }, provenance: 'methodology' }) as const;
    put(root, '.ia/src/seated.ia', law('seated', 'advisory', rowsText('governs @law mid')));
    put(root, '.ia/src/mid.ia', law('mid', 'advisory', planOnly));
    put(root, whole, law('tied', 'advisory'));
    put(root, team, law('tied', 'advisory', planOnly));
    const db = database(root, { locations: { [whole]: placed(''), [team]: placed('team') } }),
      within = db.resolveScope({ root: 'team' }).token;
    expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(() => db.get(lawAt('tied'), { within })).toThrow();
    for (const phase of PHASES.filter((other) => other !== 'plan')) {
      const body = bodyOf(db, within, { seat: lawAt('seated'), shape: 'governance', phase, depth: 2, budget: 16 });
      expect(db.get(lawAt('tied'), { within: db.resolveScope({ within, phase }).token }), phase).toBeDefined();
      expect(ids(body.loaded), phase).toEqual([lawAt('seated')]);
      expect(body.pointers, phase).toContainEqual(
        expect.objectContaining({ identity: lawAt('mid'), workspace: packAt }),
      );
    }
  });

  it("is a member of its own workspace at every other phase, though the token's occurrence is none", () => {
    // The override is the adopted base's, which lies under no declared root.
    const root = freshInit(
      undefined,
      { [lawFile('rule')]: law('rule', 'blocking', planOnly) },
      { '.ia/src/workspace.ia': pack, '.ia/src/rule.ia': law('rule', 'blocking') },
    );
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const body = bodyOf(db, within, { seat: packAt, shape: 'governance', phase, depth: 1, budget: 16 });
        expect(ids(body.rules), phase).toEqual(phase === 'plan' ? [] : [lawAt('rule')]);
      }
  });

  it('is a member of the repository by the root it lies under, where that workspace declares both', () => {
    // As `ia adopt` leaves it: the repository's workspace declares the root of the mount beside its own.
    const root = freshInit(undefined, undefined, { '.ia/src/rule.ia': law('rule', 'blocking') }),
      { open } = JSON.parse(readFileSync(resolve(root, '.ia/workspace.json'), 'utf8')) as { open: [{ path: string }] },
      mounted = `${open[0].path}/.ia/src`;
    put(root, '.ia/src/workspace.ia', `#! ia 1.0\n${bounded('alpha', '.ia/src @authored', `${mounted} @open`)}`);
    put(root, '.ia/src/rule.ia', law('rule', 'blocking', planOnly));
    const db = checked(root),
      seat = 'workspace-system/definition/workspace/alpha';
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const body = bodyOf(db, within, { seat, shape: 'governance', phase, depth: 0, budget: 16 }),
          by = { by: 'membership', root: phase === 'plan' ? '.ia/src' : mounted };
        expect(body.rules, phase).toEqual([expect.objectContaining({ identity: lawAt('rule'), via: by })]);
      }
  });
});

const covering = (...paths: string[]) =>
  `  subject\n    covers [${paths.map((path) => JSON.stringify(path)).join(', ')}]\n`;
const billing = 'src/billing/a.ts',
  finance = 'src/finance/a.ts';

// Which workspace holds a record or a path comes from the workspaces in force, too. One that holds at plan alone declares
// no root at any other phase: no other workspace holds the records under its roots there, and a path under one is
// declared past it.
describe('a @workspace that holds at plan alone', () => {
  const workspaceAt = (name: string) => `workspace-system/definition/workspace/${name}`,
    beta = `#! ia 1.0\n${bounded('beta')}${planOnly}`,
    key = { shape: 'governance', depth: 1, budget: 16 } as const;
  const checked = (root: string, options?: Parameters<typeof database>[1]): Handle => {
    const db = database(root, options);
    expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
    return db;
  };
  /** `alpha` declares `.ia/src` and names the law `next`, `beta` a folder in it and names the law `own` there. */
  const nested = (): Handle => {
    const covers = covering('.ia/src/beta/notes.md'),
      naming = (name: string) => rowsText(`cites @law ${name}`),
      root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src @authored')}${naming('next')}`);
    put(root, '.ia/src/beta/workspace.ia', `#! ia 1.0\n${bounded('beta')}${naming('own')}${planOnly}`);
    put(root, '.ia/src/next.ia', law('next', 'blocking', `${covers}${naming('own')}`));
    put(root, '.ia/src/beta/own.ia', law('own', 'blocking', covers));
    return checked(root);
  };
  const unseated = ({ unknowns }: ReturnType<typeof bodyOf>): boolean =>
    unknowns.some(({ message }) => message.startsWith('no @workspace holds the seat'));
  /** The repository's workspace, which declares no sources, so its closure is every record no workspace's root holds. */
  const undeclared = readFileSync(packetFixture, 'utf8').replace('    sources [".ia/src @authored"]\n', '');

  it('takes no law from the repository at any other phase', () => {
    const root = freshInit(undeclared);
    put(root, '.ia/src/beta.ia', beta);
    put(root, '.ia/src/beta/rule.ia', law('rule', 'blocking', covering('src/**')));
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const body = bodyOf(db, within, { ...key, seat: { path: billing }, phase }),
          outside = body.pointers.filter((entry) => entry.workspace !== undefined);
        expect(ids(body.rules), phase).toEqual(phase === 'plan' ? [] : [lawAt('rule')]);
        expect(ids(outside), phase).toEqual(phase === 'plan' ? [lawAt('rule')] : []);
      }
  });

  it('takes no law of an open mount that the repository overrides at plan either', () => {
    const covers = covering('src/**'),
      root = freshInit(undeclared, undefined, {
        '.ia/src/workspace.ia': `#! ia 1.0\n${bounded('pack', '.ia/src @open')}${planOnly}`,
        '.ia/src/rule.ia': law('rule', 'blocking', covers),
      });
    put(root, '.ia/src/rule.ia', law('rule', 'blocking', `${covers}${planOnly}`));
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const { rules } = bodyOf(db, within, { ...key, seat: { path: billing }, phase });
        expect(rules, phase).toEqual([
          expect.objectContaining({ identity: lawAt('rule'), band: phase === 'plan' ? 100 : 50 }),
        ]);
      }
  });

  it('leaves a path under its root to the workspace that declares the next one, and keeps its own records', () => {
    const db = nested();
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const at = bodyOf(db, within, { ...key, seat: { path: '.ia/src/beta/notes.md' }, phase }),
          own = bodyOf(db, within, { ...key, seat: workspaceAt('beta'), phase });
        expect(ids(at.rules), phase).toEqual([...(phase === 'plan' ? [] : [lawAt('next')]), lawAt('own')]);
        expect(ids(own.rules), phase).toEqual([lawAt('own')]);
      }
  });

  // No law covers this path: `next` is reached by the row of alpha, where act declares the path, and `own` by that of
  // beta, where the token's view does, which the body passes through though act leaves it out.
  it('leaves such a path declared at that workspace too, and the body follows the rows of both', () => {
    const db = nested();
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const { rules } = bodyOf(db, within, { ...key, shape: 'context', seat: { path: '.ia/src/beta/a.md' }, phase });
        expect(ids(rules), phase).toEqual([...(phase === 'plan' ? [] : [lawAt('next')]), lawAt('own')]);
      }
  });

  it('is named by no pointer to a record under its root at any other phase', () => {
    const db = nested();
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const { pointers } = bodyOf(db, within, { ...key, seat: lawAt('next'), phase }),
          own = pointers.filter((entry) => entry.identity === lawAt('own'));
        expect(
          own.map((entry) => entry.workspace),
          phase,
        ).toEqual([phase === 'plan' ? workspaceAt('beta') : undefined]);
      }
  });

  it('leaves a path under its root to every workspace that shares the next one', () => {
    const root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src @authored')}`);
    put(root, '.ia/src/gamma.ia', `#! ia 1.0\n${bounded('gamma', '.ia/src @authored', '.ia/src/gamma @authored')}`);
    put(root, '.ia/src/beta.ia', beta);
    put(root, '.ia/src/gamma/rule.ia', law('rule', 'blocking', covering('.ia/src/beta/**')));
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const body = bodyOf(db, within, { ...key, seat: { path: '.ia/src/beta/notes.md' }, phase });
        expect(ids(body.rules), phase).toEqual(phase === 'plan' ? [] : [lawAt('rule')]);
        expect(unseated(body), phase).toBe(false);
      }
  });

  it('holds no path at any other phase under a root it shares', () => {
    const root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src @authored')}${planOnly}`);
    put(root, '.ia/src/gamma.ia', `#! ia 1.0\n${bounded('gamma', '.ia/src @authored')}${planOnly}`);
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES)
        expect(unseated(bodyOf(db, within, { ...key, seat: { path: '.ia/src/notes.md' }, phase })), phase).toBe(
          phase !== 'plan',
        );
  });

  it("holds no seat at any other phase as the repository's own", () => {
    const root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src @authored')}${planOnly}`, undefined, {
      '.ia/src/rule.ia': law('rule', 'blocking', covering('src/**')),
    });
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const body = bodyOf(db, within, { ...key, seat: { path: billing }, phase });
        expect(ids(body.rules), phase).toEqual(phase === 'plan' ? [] : [lawAt('rule')]);
        expect(unseated(body), phase).toBe(phase !== 'plan');
      }
  });

  // The capture knows the roots of one occurrence of each @workspace, the token's (db D02a). `pack` declares its folder in
  // the repository at plan, and the root of its mount at every other phase, which the capture does not say.
  it('keeps its laws at every other phase as an override that declares other roots', () => {
    const root = freshInit(undefined, undefined, {
      '.ia/src/workspace.ia': `#! ia 1.0\n${bounded('pack', '.ia/src @open')}`,
      '.ia/src/rule.ia': law('rule', 'blocking'),
    });
    put(root, '.ia/src/pack/workspace.ia', `#! ia 1.0\n${bounded('pack')}${planOnly}`);
    put(root, '.ia/src/pack/rule.ia', law('rule', 'blocking', planOnly));
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const { rules } = bodyOf(db, within, { ...key, seat: workspaceAt('pack'), phase });
        expect(rules, phase).toEqual([
          expect.objectContaining({ identity: lawAt('rule'), band: phase === 'plan' ? 100 : 50 }),
        ]);
      }
  });

  // A root is a folder at a placement. Both occurrences of `pack` declare the folder that holds its open `rule`, but the
  // capture reads it from the override, at authored, which makes no open record a member.
  it('keeps its laws at every other phase as an override that declares a root at another placement', () => {
    const root = freshInit(),
      open = { placement: { kind: 'open', band: 50, reach: '' }, provenance: 'methodology' } as const,
      [declared, held] = ['.ia/src/opened/workspace.ia', '.ia/src/opened/sub/rule.ia'];
    put(root, declared, `#! ia 1.0\n${bounded('pack', '.ia/src/opened @open', '.ia/src/pack @authored')}`);
    put(root, held, law('rule', 'blocking'));
    put(
      root,
      '.ia/src/pack/workspace.ia',
      `#! ia 1.0\n${bounded('pack', '.ia/src/opened @authored', '.ia/src/pack @authored')}${planOnly}`,
    );
    put(root, '.ia/src/pack/rule.ia', law('rule', 'blocking', planOnly));
    const db = checked(root, { locations: { [declared]: open, [held]: open } });
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const { rules } = bodyOf(db, within, { ...key, seat: workspaceAt('pack'), phase });
        expect(rules, phase).toEqual([
          expect.objectContaining({ identity: lawAt('rule'), band: phase === 'plan' ? 100 : 50 }),
        ]);
      }
  });

  /** The open mount's own folder, as the repository names it. */
  const mounted = (root: string): string =>
    JSON.parse(readFileSync(resolve(root, '.ia/workspace.json'), 'utf8')).open[0].path;

  // The other way round: the override of `pack` alone declares the root of its mount, where no @workspace in force holds
  // `rule` at any phase but plan. So it is one of the repository's, which declares no sources.
  it.each(['open', 'runtime'] as const)(
    'hides no law from the repository as an override that alone declares its root, of a copy at %s placement',
    (kind) => {
      const covers = covering('src/**'),
        copy = '.ia/src/copy/pack.ia',
        root = freshInit(undeclared, undefined, { '.ia/src/rule.ia': law('rule', 'blocking', covers) });
      put(root, copy, `#! ia 1.0\n${bounded('pack', '.ia/src/other @open')}`);
      put(root, '.ia/src/pack.ia', `#! ia 1.0\n${bounded('pack', `${mounted(root)}/.ia/src @open`)}${planOnly}`);
      put(root, '.ia/src/rule.ia', law('rule', 'blocking', `${covers}${planOnly}`));
      const placement = { kind, band: kind === 'open' ? 50 : 0, reach: '' } as const,
        db = checked(root, { locations: { [copy]: { placement, provenance: 'methodology' } } });
      for (const within of unphased(db))
        for (const phase of PHASES) {
          const { rules } = bodyOf(db, within, { ...key, seat: { path: billing }, phase });
          expect(rules, phase).toEqual([
            expect.objectContaining({ identity: lawAt('rule'), band: phase === 'plan' ? 100 : 50 }),
          ]);
        }
    },
  );

  // One that declares the same roots moves nothing, though it spells them from the repository's tree, in another order, one
  // of them twice and beside an entry that declares none: `rule`, adopted at plan alone, is at every other phase the law
  // of a folder in the mount that alpha declares, so `pack` only points to it.
  it('changes nothing as an override that declares the same roots', () => {
    const cites = rowsText('cites @law rule'),
      root = freshInit(
        undefined,
        { [lawFile('rule')]: law('rule', 'blocking', planOnly) },
        {
          '.ia/src/workspace.ia': `#! ia 1.0\n${bounded('pack', '.ia/src @open', '.ia/src/more @open')}${cites}`,
          '.ia/src/sub/rule.ia': law('rule', 'blocking'),
        },
      ),
      mount = mounted(root),
      again = `${mount}/.ia/src @open`,
      same = bounded('pack', `${mount}/.ia/src/more @open`, 'docs', `${mount}/.ia/src/ @open`, again);
    put(
      root,
      '.ia/src/workspace.ia',
      `#! ia 1.0\n${bounded('alpha', '.ia/src @authored', `${mount}/.ia/src/sub @open`)}`,
    );
    put(root, '.ia/src/pack.ia', `#! ia 1.0\n${same}${cites}${planOnly}`);
    const db = checked(root);
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const { rules, pointers } = bodyOf(db, within, { ...key, seat: workspaceAt('pack'), phase }),
          cited = pointers.filter((entry) => entry.identity === lawAt('rule'));
        expect(rules, phase).toEqual([]);
        expect(
          cited.map((entry) => entry.workspace),
          phase,
        ).toEqual([phase === 'plan' ? undefined : workspaceAt('alpha')]);
      }
  });

  // A copy at runtime placement is no part of a body, so there the path is as one no @workspace holds.
  it("holds no path at any other phase, under its root or as the repository's own, by a copy at runtime placement", () => {
    const alpha = bounded('alpha', '.ia/src @authored'),
      root = freshInit(`#! ia 1.0\n${alpha}${planOnly}`, undefined, {
        '.ia/src/rule.ia': law('rule', 'blocking', covering('src/**', '.ia/src/beta/**')),
      }),
      copies = Object.entries({
        '.ia/src/beta/beta.ia': bounded('beta'),
        '.ia/src/beta/alpha.ia': alpha,
      });
    put(root, '.ia/src/beta.ia', beta);
    for (const [path, stated] of copies) put(root, path, `#! ia 1.0\n${stated}`);
    const placement = { kind: 'runtime', band: 0, reach: '' } as const,
      db = checked(root, {
        locations: Object.fromEntries(copies.map(([path]) => [path, { placement, provenance: 'runtime' }])),
      });
    for (const within of unphased(db))
      for (const phase of PHASES)
        for (const path of ['.ia/src/beta/notes.md', billing]) {
          const body = bodyOf(db, within, { ...key, seat: { path }, phase }),
            held = phase === 'plan';
          expect([ids(body.rules), unseated(body)], `${phase} ${path}`).toEqual([held ? [] : [lawAt('rule')], !held]);
        }
  });

  // One at runtime placement is no part of a body at any phase, so none leaves it out. `rule`, which the repository puts
  // under its root at plan alone, is at every other phase the law of an open mount, so the body only points to it.
  it('changes nothing where a @workspace at runtime placement holds the seat', () => {
    const placed = '.ia/src/beta.ia',
      root = freshInit(undefined, undefined, { '.ia/src/rule.ia': law('rule', 'blocking') });
    put(root, placed, `#! ia 1.0\n${bounded('beta')}`);
    put(root, '.ia/src/beta/rule.ia', law('rule', 'blocking', planOnly));
    put(root, '.ia/src/beta/seated.ia', law('seated', 'advisory', rowsText('governed-by @law rule')));
    const db = checked(root, {
      locations: { [placed]: { placement: { kind: 'runtime', band: 0, reach: '' }, provenance: 'runtime' } },
    });
    for (const within of unphased(db))
      for (const phase of PHASES) {
        const { rules, pointers } = bodyOf(db, within, { ...key, seat: lawAt('seated'), phase });
        expect(ids(rules), phase).toEqual(phase === 'plan' ? [lawAt('rule')] : []);
        expect(ids(pointers).includes(lawAt('rule')), phase).toBe(phase !== 'plan');
      }
  });

  // A copy of a @workspace for the folder `team` holds there at every phase, so none leaves it out either, though the
  // capture reads the roots of the one it copies. `rule` moves as in the case above.
  it('changes nothing where a copy of a @workspace for a folder holds the seat', () => {
    const [declared, copied] = ['.ia/src/beta.ia', '.ia/src/team/beta.ia'],
      root = freshInit(undefined, undefined, { '.ia/src/rule.ia': law('rule', 'blocking') }),
      provenance = 'methodology';
    put(root, declared, `#! ia 1.0\n${bounded('beta')}`);
    put(root, copied, `#! ia 1.0\n${bounded('beta', 'team @authored')}`);
    put(root, '.ia/src/beta/rule.ia', law('rule', 'blocking', planOnly));
    put(root, '.ia/src/beta/seated.ia', law('seated', 'advisory', rowsText('governed-by @law rule')));
    const db = checked(root, {
        locations: {
          [declared]: { placement: { kind: 'adopted', band: 90, reach: '' }, provenance },
          [copied]: { placement: { kind: 'authored', band: 100, reach: 'team' }, provenance },
        },
      }),
      within = db.resolveScope({ root: 'team' }).token;
    expect(db.get(workspaceAt('beta'), { within })?.source.path).toBe(copied);
    for (const phase of PHASES) {
      const { rules, pointers } = bodyOf(db, within, { ...key, seat: lawAt('seated'), phase });
      expect(ids(rules), phase).toEqual(phase === 'plan' ? [lawAt('rule')] : []);
      expect(ids(pointers).includes(lawAt('rule')), phase).toBe(phase !== 'plan');
    }
  });
});

// A token bound to no phase can hold nothing of a @workspace that is in force at the key's phase: its view holds neither
// of two copies that tie in it, nor a winner its boundary lacks (db D07). Such a @workspace places the seat and the
// records as it does through a scope bound to the phase, so the body reserves the laws that one does, but names it nowhere.
describe('a @workspace its scope does not hold', () => {
  const pack = 'workspace-system/definition/workspace/pack',
    [declared, copied] = ['.ia/src/pack/workspace.ia', '.ia/src/team/workspace.ia'],
    key = { shape: 'governance', depth: 1, budget: 16 } as const;
  /**
   * `root` with a `pack` of the text `stated` and a copy of it for the folder `team` that holds at plan alone. Read at
   * `team`, the two tie where the copy is adopted too; an authored one wins, outside the boundary of the whole workspace.
   * So `pack` is in force at every phase but plan. Each path of `opened` is a record of an open mount.
   */
  const unheld = (
    root: string,
    stated = bounded('pack'),
    opened: readonly string[] = [],
    kinds: readonly ('adopted' | 'authored')[] = ['adopted', 'authored'],
  ): readonly (readonly [Handle, string])[] => {
    put(root, declared, `#! ia 1.0\n${stated}`);
    put(root, copied, `#! ia 1.0\n${stated}${planOnly}`);
    return kinds.map((kind) => {
      const provenance = 'methodology',
        db = database(root, {
          locations: {
            [declared]: { placement: { kind: 'adopted', band: 90, reach: '' }, provenance },
            [copied]: { placement: { kind, band: kind === 'adopted' ? 90 : 100, reach: 'team' }, provenance },
            ...Object.fromEntries(
              opened.map((path) => [path, { placement: { kind: 'open', band: 50, reach: '' }, provenance }] as const),
            ),
          },
        }),
        whole = kind === 'authored' ? { within: db.resolveScope().token } : {},
        within = db.resolveScope({ ...whole, root: 'team' }).token;
      expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
      expect(() => db.get(pack, { within })).toThrow();
      expect(db.get(pack, { within: db.resolveScope({ within, phase: 'act' }).token })).toBeDefined();
      return [db, within];
    });
  };
  /** The body for `seat` at `phase`, which names `pack` nowhere and reserves the laws a scope bound to the phase does. */
  const bodyAt = (db: Handle, within: string, seat: NonNullable<ScopeKey['seat']>, phase: Phase) => {
    const asked = { ...key, seat, phase },
      body = bodyOf(db, within, asked),
      bound = bodyOf(db, db.resolveScope({ within, phase }).token, asked);
    expect(JSON.stringify(body), phase).not.toContain(pack);
    expect(ids(body.rules), JSON.stringify([phase, seat])).toEqual(ids(bound.rules));
    return body;
  };
  /** The laws reserved for `seat`, in any order: `held` at each phase but plan, where `pack` is in force, and `atPlan`. */
  const reserves = (
    [db, within]: readonly [Handle, string],
    seat: NonNullable<ScopeKey['seat']>,
    held: readonly string[],
    atPlan: readonly string[],
  ): void => {
    for (const phase of PHASES)
      expect(new Set(ids(bodyAt(db, within, seat, phase).rules)), JSON.stringify([phase, seat])).toEqual(
        new Set(phase === 'plan' ? atPlan : held),
      );
  };
  const undeclared = readFileSync(packetFixture, 'utf8').replace('    sources [".ia/src @authored"]\n', '');

  it('holds the paths and the records under its root, and hides their laws from no other', () => {
    const root = freshInit(undeclared);
    put(root, '.ia/src/pack/rule.ia', law('rule', 'blocking', covering('src/**', '.ia/src/pack/**')));
    put(root, '.ia/src/pack/seated.ia', law('seated', 'advisory', rowsText('governed-by @law rule')));
    for (const scope of unheld(root)) {
      for (const seat of [{ path: '.ia/src/pack/notes.md' }, lawAt('seated')])
        reserves(scope, seat, [lawAt('rule')], [lawAt('rule')]);
      reserves(scope, { path: billing }, [], [lawAt('rule')]);
    }
  });

  // The law lies in `alpha`, where the token's view puts the path and the adopted record too. `alpha` also declares the
  // folder that record is adopted from.
  it("holds a path and an adopted record as the repository's own", () => {
    const alpha = 'workspace-system/definition/workspace/alpha',
      root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src @authored', '.ia/adopted @adopted')}`, {
        [lawFile('seated')]: law('seated', 'advisory', rowsText('governed-by @law rule')),
      });
    put(root, '.ia/src/rule.ia', law('rule', 'blocking', covering('src/**')));
    for (const [db, within] of unheld(root, bounded('pack', '. @authored')))
      for (const seat of [{ path: billing }, lawAt('seated')])
        for (const phase of PHASES) {
          const { rules, pointers } = bodyAt(db, within, seat, phase),
            outside = pointers.filter((entry) => entry.identity === lawAt('rule')).map((entry) => entry.workspace);
          expect([ids(rules), outside], phase).toEqual(phase === 'plan' ? [[lawAt('rule')], []] : [[], [alpha]]);
        }
  });

  // `beta`, the repository's own, holds at plan alone, so at every other phase the seat is a record of `pack`.
  it("holds a record of the floor as the repository's own past one that holds at plan alone", () => {
    const root = freshInit(`#! ia 1.0\n${bounded('beta', 'src @authored')}${planOnly}`);
    put(root, '.ia/src/rule.ia', law('rule', 'blocking'));
    for (const scope of unheld(root, bounded('pack', '. @authored')))
      reserves(scope, governanceSystem, [lawAt('rule'), lawId], [lawId]);
  });

  // The override of `rule` at plan lies under the root of `alpha`, where the token's view puts the law and seats the path.
  // At every other phase the law and the path both lie under the root of `pack`.
  it('holds a path with a law under its root, though an override of the law lies elsewhere', () => {
    const covers = covering('.ia/src/pack/**'),
      held = '.ia/src/pack/rule.ia',
      root = freshInit(`#! ia 1.0\n${bounded('alpha')}`);
    put(root, held, law('rule', 'blocking', covers));
    put(root, '.ia/src/alpha/rule.ia', law('rule', 'blocking', `${covers}${planOnly}`));
    for (const scope of unheld(root, undefined, [held]))
      reserves(scope, { path: '.ia/src/pack/notes.md' }, [lawAt('rule')], [lawAt('rule')]);
  });

  it('is named by no pointer to a record under its root', () => {
    const root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src @authored')}`);
    put(root, '.ia/src/pack/rule.ia', law('rule', 'blocking'));
    put(root, '.ia/src/citing.ia', law('citing', 'advisory', rowsText('cites @law rule')));
    for (const [db, within] of unheld(root))
      for (const phase of PHASES) {
        const { pointers } = bodyAt(db, within, lawAt('citing'), phase),
          cited = pointers.filter((entry) => entry.identity === lawAt('rule'));
        expect(
          cited.map((entry) => entry.workspace),
          phase,
        ).toEqual([undefined]);
      }
  });

  it('adds no record to a root it shares', () => {
    const covers = covering('.ia/src/**'),
      root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src @authored')}`, undefined, {
        '.ia/src/stray.ia': law('stray', 'blocking', covers),
      });
    put(root, '.ia/src/rule.ia', law('rule', 'blocking', covers));
    for (const scope of unheld(root, bounded('pack', '.ia/src @authored')))
      reserves(scope, { path: '.ia/src/notes.md' }, [lawAt('rule')], [lawAt('rule')]);
  });

  // `beta` declares a folder under the root that `alpha` and `pack` share, and holds at plan alone.
  it('leaves a path to the @workspace it shares a root with, past one that holds at plan alone', () => {
    const root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src/pack @authored')}`);
    put(root, '.ia/src/beta.ia', `#! ia 1.0\n${bounded('beta', '.ia/src/pack/beta @authored')}${planOnly}`);
    put(root, '.ia/src/pack/rule.ia', law('rule', 'blocking', covering('.ia/src/pack/**')));
    for (const scope of unheld(root)) reserves(scope, { path: '.ia/src/pack/beta/notes.md' }, [lawAt('rule')], []);
  });

  // `seated` lies in `alpha` at every phase but plan, where its override lies in `beta` with the law `rule`.
  it('opens no other @workspace to a walk by a root it declares elsewhere', () => {
    const held = '.ia/src/alpha/seated.ia',
      root = freshInit(`#! ia 1.0\n${bounded('alpha', '.ia/src/alpha @open')}${bounded('beta', '.ia/src @authored')}`);
    put(root, held, law('seated', 'advisory', rowsText('governed-by @law rule')));
    put(root, '.ia/src/seated.ia', law('seated', 'advisory', planOnly));
    put(root, '.ia/src/rule.ia', law('rule', 'blocking'));
    for (const scope of unheld(root, bounded('pack', 'tmp @authored'), [held]))
      reserves(scope, lawAt('seated'), [], []);
  });

  // An authored override of `pack` at plan ties with the copy for `team`. The capture reads its root, the whole tree, which
  // no @workspace in force at another phase declares, so a scope bound to one gives `pack` the law of the repository.
  it('hides no law from the repository by a root that an override of it alone declares', () => {
    const root = freshInit(undeclared);
    put(root, '.ia/src/rule.ia', law('rule', 'blocking', covering('src/**')));
    put(root, '.ia/src/pack.ia', `#! ia 1.0\n${bounded('pack', '.ia/src @authored')}${planOnly}`);
    for (const [db, within] of unheld(root, undefined, [], ['authored']))
      for (const phase of PHASES) {
        const body = bodyOf(db, within, { ...key, seat: { path: billing }, phase });
        expect(ids(body.rules), phase).toEqual([lawAt('rule')]);
        expect(JSON.stringify(body), phase).not.toContain(pack);
      }
  });

  // The repository's one @workspace declares no root, so its closure is the one of a seat no @workspace holds.
  it('is named by no note', () => {
    const root = freshInit(law('rule', 'blocking', covering('src/**')));
    for (const [db, within] of unheld(root, bounded('pack').replace(/ {4}sources .*\n/, '')))
      for (const phase of PHASES) {
        const { rules, unknowns } = bodyAt(db, within, { path: billing }, phase);
        expect(ids(rules), phase).toEqual([lawAt('rule')]);
        expect(unknowns, phase).toContainEqual(
          expect.objectContaining({ message: expect.stringMatching(/^no @workspace holds the seat/) }),
        );
      }
  });
});

// A record act leaves out is passed through where its no-phase winner lies. The copy of `gone` at runtime placement, the
// one in force at act, is no part of a body and moves nothing. The override of `seated` makes the phase's closure read.
it('passes through a record where its no-phase winner lies, whatever copy holds at runtime placement', () => {
  const placed = '.ia/src/runtime/gone.ia',
    root = freshInit(undefined, { [lawFile('seated')]: law('seated', 'advisory', rowsText('governs @law gone')) });
  put(root, lawFile('seated'), law('seated', 'advisory', planOnly));
  put(root, lawFile('gone'), law('gone', 'advisory', `${planOnly}${rowsText('governs @law behind')}`));
  put(root, placed, law('gone', 'advisory'));
  put(root, lawFile('behind'), law('behind', 'blocking'));
  const db = database(root, {
    locations: { [placed]: { placement: { kind: 'runtime', band: 0, reach: '' }, provenance: 'runtime' } },
  });
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  for (const within of unphased(db)) {
    const key = { seat: lawAt('seated'), shape: 'governance', phase: 'act', depth: 2, budget: 16 } as const,
      body = bodyOf(db, within, key);
    expect(body.rules).toEqual([expect.objectContaining({ identity: lawAt('behind'), hop: 2 })]);
    expect(body.omittedRules).toEqual([leftOut('gone')]);
    expect(body.pointers).toEqual([]);
  }
});

// A path is seated in the workspace that holds the record it is declared at, here a @system, as the key's phase holds that
// record. `beta` overrides the adopted template-system at plan alone, which seats a path in its folder in `beta`. At every
// other phase the @system is adopted, so the path is seated in the repository's own workspace, `alpha`, whose blocking law
// covers it.
it("seats a path in the workspace that holds its @system at the key's phase", () => {
  const folder = '.ia/src/systems/template-system',
    root = freshInit(`#! ia 1.0\n${bounded('alpha')}`),
    adopted = readFileSync(resolve(root, `vendor/foundation/${folder}/system.ia`), 'utf8');
  put(root, '.ia/src/beta.ia', `#! ia 1.0\n${bounded('beta')}`);
  put(root, '.ia/src/beta/system.ia', `${adopted.trimEnd()}\n${planOnly}`);
  put(root, '.ia/src/alpha/rule.ia', law('rule', 'blocking', covering(`${folder}/**`)));
  const db = database(root);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  for (const within of unphased(db))
    for (const phase of PHASES) {
      const seat = { path: `${folder}/notes.md` },
        body = bodyOf(db, within, { seat, shape: 'governance', phase, depth: 1, budget: 16 }),
        outside = body.pointers.filter((entry) => entry.workspace === 'workspace-system/definition/workspace/alpha');
      expect(ids(body.rules), phase).toEqual(phase === 'plan' ? [] : [lawAt('rule')]);
      expect(ids(outside), phase).toEqual(phase === 'plan' ? [lawAt('rule')] : []);
    }
});

// #386: through a token bound to no phase, the scope chooses which records may claim a location and the key's phase
// which claim each makes. The adopted law `kept` claims src/billing, and its authored override, which holds at plan
// alone, claims src/finance. The law `other` claims both, at every phase.
it("reads a location's claimants through a narrowed scope as the records it holds, by the claims in force", () => {
  const file = `${records}/kept.ia`;
  const root = freshInit(undefined, {
    [file]: law('kept', 'blocking', covering('src/billing/**')),
    [`${records}/other.ia`]: law('other', 'blocking', covering('src/billing/**', 'src/finance/**')),
  });
  put(
    root,
    file,
    law('kept', 'blocking', `${covering('src/finance/**')}  activation\n    activate when phase is plan\n`),
  );
  const db = database(root),
    [kept, other] = [lawAt('kept'), lawAt('other')];
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  for (const phase of PHASES)
    for (const path of [billing, finance]) {
      const claimed = path === (phase === 'plan' ? finance : billing) ? [kept] : [],
        key = { seat: { path }, shape: 'governance', phase, depth: 0, budget: 0 } as const;
      for (const [boundary, expected] of [
        [{}, [...claimed, other]],
        [{ identities: [kept] }, claimed],
        [{ identities: [other] }, [other]],
      ] as const) {
        const { token: within } = db.resolveScope(boundary),
          body = bodyOf(db, within, key);
        // Laws of one band and severity rank by identity, and an override outranks both.
        expect(ids(body.rules), JSON.stringify([key, boundary])).toEqual(expected);
        expect(ids(bodyOf(db, db.resolveScope({ within, phase }).token, key).rules)).toEqual(ids(body.rules));
        // A law outside the scope is named nowhere, not even as left out.
        for (const law of [kept, other])
          if ('identities' in boundary && !(boundary.identities as readonly string[]).includes(law))
            expect(named(body)).not.toContain(law);
      }
    }
});

// #386: narrowing a scope to a root adds no occurrence its boundary lacks (db D07). So an override that reaches that root
// alone, stated here by a host placing its own sources, leaves a token bound to no phase holding nothing of the record
// at any phase, though its child at the key's phase holds the adopted law. The body composes what its token holds:
// it names no record a read through the token refuses, and a scope bound to the key's phase reserves the law.
it('composes no claimant its narrowed scope holds at one phase only, which a scope bound to that phase reserves', () => {
  const overlay = `${records}/overlay.ia`,
    root = workspace();
  put(root, lawPath, law('sample-rule', 'blocking', covering('src/billing/**')));
  put(
    root,
    overlay,
    law('sample-rule', 'blocking', `${covering('src/finance/**')}  activation\n    activate when phase is plan\n`),
  );
  const db = database(root, {
    locations: {
      [lawPath]: { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' },
      [overlay]: { placement: { kind: 'authored', band: 100, reach: 'team' }, provenance: 'workspace' },
    },
  });
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  const team = db.resolveScope({ within: db.resolveScope().token, root: 'team' }).token,
    reserved = (within: string, path: string, phase: Phase) =>
      bodyOf(db, within, { seat: { path }, shape: 'governance', phase, depth: 0, budget: 0 }).rules.map((rule) => [
        rule.identity,
        rule.band,
      ]);
  for (const phase of PHASES)
    for (const seat of [{ path: billing }, { path: finance }, governanceSystem]) {
      const body = bodyOf(db, team, { seat, shape: 'governance', phase, depth: 2 });
      expect(named(body)).not.toContain(lawId);
      for (const identity of named(body)) expect(db.get(identity, { within: team }), identity).toBeDefined();
    }
  // The same boundary at the key's phase, as `ia context` reads it, holds the adopted law; at plan the override hides it.
  const act = db.resolveScope({ within: team, phase: 'act' }).token,
    plan = db.resolveScope({ within: team, phase: 'plan' }).token;
  expect(governanceContext(db, team, 'act').included.some((entry) => entry.identity === lawId)).toBe(true);
  expect([reserved(act, billing, 'act'), reserved(act, finance, 'act')]).toEqual([[[lawId, 90]], []]);
  expect([reserved(plan, billing, 'plan'), reserved(plan, finance, 'plan')]).toEqual([[], []]);
  // Issued at the root itself, the boundary holds both occurrences, and each phase claims by its own.
  const issued = db.resolveScope({ root: 'team' }).token;
  expect([reserved(issued, billing, 'act'), reserved(issued, finance, 'act')]).toEqual([[[lawId, 90]], []]);
  expect([reserved(issued, billing, 'plan'), reserved(issued, finance, 'plan')]).toEqual([[], [[lawId, 100]]]);
});
