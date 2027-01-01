import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Door, context, deliveryView, position, readBody } from '../src/index.js';
import type { DeliveryView, Packet, PositionBody } from '../src/index.js';
import { database, lawId, put, workspace } from './workspace.js';

const PREFIXES: Readonly<Record<string, string>> = {
  spec: 'work-system/contract',
  observation: 'learning-system/definition',
};
const id = (word: string, name: string): string => `${PREFIXES[word] ?? 'work-system/definition'}/${word}/${name}`;
const STEWARD = 'agent-system/binding/agent/work-steward';

function obs(
  name: string,
  subject: string,
  revision: string,
  evaluator: string | null = 'ia-compliance@1.1.0',
  actor = 'ia-compliance@1.1.0',
  verdict = 'success',
): string {
  return [
    `@observation ${name}`,
    '  meaning',
    `    says "Observation ${name}."`,
    '    answers "Did it pass?"',
    '  evidence',
    '    origin check',
    `    actor "${actor}"`,
    '    observed-at "2026-10-08T00:00:00Z"',
    '    captured-at "2026-10-08T00:00:00Z"',
    '    workspace "maturity-fixture"',
    `    locator "${subject}"`,
    `    revision "${revision}"`,
    `    bundle ".ia/obs/${name}.json"`,
    `    digest "${'0'.repeat(64)}"`,
    '    availability unavailable',
    `    subject ${subject}`,
    `    subject-revision "${revision}"`,
    ...(evaluator === null ? [] : [`    evaluator "${evaluator}"`]),
    '    move Verification',
    `    verdict ${verdict}`,
    '  interpretation',
    '    applies "Current revision."',
    '    limits "Fixture."',
    '    reason "Exit evidence."',
    '    basis inference',
    '  retention',
    '    status retained',
    '',
  ].join('\n');
}

describe('work-word maturity and independent verification (inventarch/ia#156)', () => {
  it('maps every status of all five work words to provisional or ratified, and leaves non-work words unmarked', () => {
    const root = workspace();
    const decisionStatuses = ['open', 'made', 'superseded', 'withdrawn'] as const;
    const specStatuses = ['draft', 'accepted', 'superseded', 'withdrawn'] as const;
    const workStatuses = ['proposed', 'open', 'held', 'closed', 'dropped', 'superseded'] as const;

    const lines: string[] = [
      '#! ia 1.0',
      '',
      '@workspace maturity-all',
      '  meaning',
      '    says "Workspace exercising every work-word status."',
      '    answers "What does this workspace hold?"',
      '  composition',
      '    systems [@system work-system, @system learning-system, @system agent-system, @system workspace-system]',
      '    sources [".ia/src @authored"]',
      '',
      '@agent author-agent',
      '  meaning',
      '    says "Owns fixture tasks."',
      '    answers "Who owns tasks?"',
      '  governance',
      '    applies [task]',
      '',
      ...decisionStatuses.map(
        (status) =>
          `@decision d-${status}\n  meaning\n    says "Decision ${status}."\n  work\n    title "Decision ${status}"\n    status ${status}\n  decision\n    question "Q?"\n    choice "yes"\n`,
      ),
      ...specStatuses.map(
        (status) =>
          `@spec s-${status}\n  meaning\n    says "Spec ${status}."\n  work\n    title "Spec ${status}"\n    status ${status}\n`,
      ),
      ...workStatuses.map(
        (status) =>
          `@plan p-${status}\n  meaning\n    says "Plan ${status}."\n  work\n    title "Plan ${status}"\n    status ${status}\n`,
      ),
      '@plan p-closed-evidenced\n  meaning\n    says "Closed plan backed by satisfied milestone."\n  work\n    title "Plan closed evidenced"\n    status closed\n',
      ...workStatuses.map(
        (status) =>
          `@milestone m-${status}\n  meaning\n    says "Milestone ${status}."\n  work\n    title "Milestone ${status}"\n    status ${status}\n    plan @plan p-open\n    exit "Done."\n`,
      ),
      '@milestone m-closed-evidenced\n  meaning\n    says "Closed milestone backed by independent task evidence."\n  work\n    title "Milestone closed evidenced"\n    status closed\n    plan @plan p-closed-evidenced\n    exit "Done."\n',
      ...workStatuses.map(
        (status) =>
          `@task t-${status}\n  meaning\n    says "Task ${status}."\n  work\n    title "Task ${status}"\n    status ${status}\n    milestone @milestone m-open\n`,
      ),
      '@task t-closed-evidenced\n  meaning\n    says "Closed task with independent exit evidence."\n  work\n    title "Task closed evidenced"\n    status closed\n    milestone @milestone m-closed-evidenced\n    owner-agent @agent author-agent\n',
      '@task t-open-evidenced\n  meaning\n    says "Open task with independent exit evidence stays provisional."\n  work\n    title "Task open evidenced"\n    status open\n    milestone @milestone m-open\n    owner-agent @agent author-agent\n',
      '@task t-closed-self\n  meaning\n    says "Closed task with only self-attributed exit evidence stays provisional."\n  work\n    title "Task closed self"\n    status closed\n    milestone @milestone m-open\n    owner-agent @agent author-agent\n',
    ];
    put(root, '.ia/src/all-statuses.ia', lines.join('\n'));
    const firstDb = database(root);
    put(
      root,
      '.ia/src/all-evidence.ia',
      [
        '#! ia 1.0',
        '',
        obs('ev-closed', '@task t-closed-evidenced', firstDb.get(id('task', 't-closed-evidenced'))!.digest),
        obs('ev-open', '@task t-open-evidenced', firstDb.get(id('task', 't-open-evidenced'))!.digest),
        obs(
          'ev-self',
          '@task t-closed-self',
          firstDb.get(id('task', 't-closed-self'))!.digest,
          'agent-system/binding/agent/author-agent',
          'author',
        ),
      ].join('\n'),
    );

    const db = database(root);
    const read = (locator: string) => {
      const got = readBody(db, locator, { read: (path) => readFileSync(resolve(root, path)) });
      if (!got.ok) throw new Error(`${locator}: ${got.code}: ${got.message}`);
      return got.body;
    };

    // Decision statuses
    expect(read(id('decision', 'd-made')).maturity).toBe('ratified');
    for (const s of ['open', 'superseded', 'withdrawn'])
      expect(read(id('decision', `d-${s}`)).maturity, s).toBe('provisional');

    // Spec statuses
    expect(read(id('spec', 's-accepted')).maturity).toBe('ratified');
    for (const s of ['draft', 'superseded', 'withdrawn'])
      expect(read(id('spec', `s-${s}`)).maturity, s).toBe('provisional');

    // Task statuses: only closed + independent exit evidence is ratified
    for (const s of workStatuses) expect(read(id('task', `t-${s}`)).maturity, `task ${s}`).toBe('provisional');
    expect(read(id('task', 't-open-evidenced')).maturity).toBe('provisional');
    expect(read(id('task', 't-closed-self')).maturity).toBe('provisional');
    expect(read(id('task', 't-closed-evidenced')).maturity).toBe('ratified');

    // Milestone statuses: only closed + independently satisfied is ratified
    for (const s of workStatuses)
      expect(read(id('milestone', `m-${s}`)).maturity, `milestone ${s}`).toBe('provisional');
    expect(read(id('milestone', 'm-closed-evidenced')).maturity).toBe('ratified');

    // Plan statuses: only closed + independently satisfied is ratified
    for (const s of workStatuses) expect(read(id('plan', `p-${s}`)).maturity, `plan ${s}`).toBe('provisional');
    expect(read(id('plan', 'p-closed-evidenced')).maturity).toBe('ratified');

    // Non-work words carry no maturity field
    for (const nonWork of [
      'agent-system/binding/agent/author-agent',
      lawId,
      'workspace-system/definition/workspace/maturity-all',
      id('observation', 'ev-closed'),
    ]) {
      const body = read(nonWork);
      expect(Object.hasOwn(body, 'maturity'), nonWork).toBe(false);
    }
  });

  it('marks mixed provisional and ratified records in position and context packets, while keeping runtime evidence out of position', () => {
    const root = workspace();
    put(
      root,
      '.ia/src/mixed.ia',
      [
        '#! ia 1.0',
        '',
        '@workspace mixed',
        '  meaning',
        '    says "Mixed maturity workspace."',
        '    answers "What does mixed hold?"',
        '  composition',
        '    systems [@system work-system, @system learning-system, @system agent-system, @system workspace-system]',
        '    sources [".ia/src @authored"]',
        '',
        '@spec settled-spec',
        '  meaning',
        '    says "Accepted specification for mixed packet test."',
        '  work',
        '    title "Settled spec"',
        '    status accepted',
        '',
        '@spec working-spec',
        '  meaning',
        '    says "Draft specification for mixed packet test."',
        '  work',
        '    title "Working spec"',
        '    status draft',
        '',
        '@decision settled-decision',
        '  meaning',
        '    says "Made decision for mixed packet test."',
        '  work',
        '    title "Settled decision"',
        '    status made',
        '    owner "alice"',
        '  decision',
        '    question "Settle?"',
        '    decider "bob"',
        '    choice "yes"',
        '',
        '@decision self-ratified-decision',
        '  meaning',
        '    says "Self-ratified decision for mixed packet test."',
        '  work',
        '    title "Self-ratified decision"',
        '    status made',
        '    owner "Alice"',
        '  decision',
        '    question "Self?"',
        '    decider "alice"',
        '    choice "yes"',
        '',
        '@decision open-decision',
        '  meaning',
        '    says "Open decision for mixed packet test."',
        '  work',
        '    title "Open decision"',
        '    status open',
        '  decision',
        '    question "Open?"',
        '',
      ].join('\n'),
    );
    const db = database(root),
      within = db.resolveScope().token;

    // Position output at the workspace mixes both maturities across loaded and pointers (K0 included)
    const posOut = position(db, within, { shape: 'context', phase: 'orient', depth: 1, budget: 32 });
    const pos: PositionBody = posOut.body;
    const allPos = [...pos.loaded, ...pos.pointers].filter(
      (entry): entry is Exclude<typeof entry, { path: string }> => 'identity' in entry,
    );
    expect(allPos.every((entry) => !('maturity' in entry))).toBe(true);
    expect(posOut.maturity?.[id('spec', 'settled-spec')]).toEqual({ maturity: 'ratified' });
    expect(posOut.maturity?.[id('spec', 'working-spec')]).toEqual({ maturity: 'provisional' });
    expect(posOut.maturity?.[id('decision', 'settled-decision')]).toEqual({ maturity: 'ratified' });
    expect(posOut.maturity?.[id('decision', 'self-ratified-decision')]).toEqual({
      maturity: 'ratified',
      selfRatified: true,
    });
    expect(posOut.maturity?.[id('decision', 'open-decision')]).toEqual({ maturity: 'provisional' });
    expect(posOut.maturity?.['workspace-system/definition/workspace/mixed']).toBeUndefined();
    // K0 (budget 0, pointers only) marks every work-word record appearing in K0's body while keeping PositionBody digest-stable.
    const k0Out = position(db, within);
    const k0WorkIds = k0Out.body.pointers
      .filter((entry) => entry.system === 'work-system')
      .map((entry) => entry.identity);
    expect(k0WorkIds.length).toBeGreaterThan(0);
    for (const workId of k0WorkIds) expect(k0Out.maturity?.[workId]).toEqual(posOut.maturity?.[workId]);
    expect(Object.keys(k0Out.maturity ?? {}).sort()).toEqual([...k0WorkIds].sort());

    // Context packet mixing both maturities
    const got = context(
      db,
      { within, text: 'mixed packet test', coordinate: { phase: 'orient', primitive: 'Memory' } },
      { tokens: 50_000, records: 50 },
    );
    if (!got.ok) throw new Error(got.message);
    const packet: Packet = got.packet;
    const entryOf = (identity: string) => packet.included.find((e) => e.identity === identity);
    expect(entryOf(id('spec', 'settled-spec'))?.maturity).toBe('ratified');
    expect(entryOf(id('spec', 'working-spec'))?.maturity).toBe('provisional');
    expect(entryOf(id('decision', 'settled-decision'))?.maturity).toBe('ratified');
    expect(entryOf(id('decision', 'self-ratified-decision'))).toMatchObject({
      maturity: 'ratified',
      selfRatified: true,
    });
    expect(entryOf(id('decision', 'open-decision'))?.maturity).toBe('provisional');

    // Door parity on read, position and context
    const gate = new Door(root, { cache: false });
    try {
      const doorRead = gate.request({
        operation: 'read',
        params: { locator: id('decision', 'self-ratified-decision') },
      });
      expect(doorRead).toMatchObject({ ok: true, result: { maturity: 'ratified', selfRatified: true } });
      const doorPos = gate.request({
        operation: 'position',
        params: { shape: 'context', phase: 'orient', depth: 1, budget: 32 },
      });
      expect(JSON.stringify(doorPos)).toBe(
        JSON.stringify({
          ok: true,
          result: position(db, within, { shape: 'context', phase: 'orient', depth: 1, budget: 32 }),
        }),
      );
    } finally {
      gate.close();
    }
  });

  it('rejects self-attributed evidence (agent or free-text owner), accepts independent evidence over it, marks provisional basis lines and reports self-ratified decisions', () => {
    const root = workspace();
    put(
      root,
      '.ia/src/plan.ia',
      [
        '#! ia 1.0',
        '',
        '@workspace delivery',
        '  meaning',
        '    says "Delivery standing conformance fixture."',
        '    answers "What does delivery hold?"',
        '  composition',
        '    systems [@system work-system, @system learning-system, @system agent-system, @system workspace-system]',
        '    sources [".ia/src @authored"]',
        '',
        '@agent worker-a',
        '  meaning',
        '    says "Worker agent A."',
        '    answers "Who is worker A?"',
        '  governance',
        '    applies [task]',
        '',
        '@plan release',
        '  meaning',
        '    says "Release plan."',
        '  work',
        '    title "Release"',
        '    status open',
        '',
        '@milestone m1',
        '  meaning',
        '    says "First milestone."',
        '  work',
        '    title "M1"',
        '    status open',
        '    plan @plan release',
        '    exit "Tasks verified independently."',
        '',
        '@decision provisional-choice',
        '  meaning',
        '    says "An open decision that records a provisional choice."',
        '  work',
        '    title "Provisional choice"',
        '    status open',
        '    owner "alice"',
        '  decision',
        '    question "Which option?"',
        '    choice "draft-option"',
        `    effective-revision "${'1'.repeat(64)}"`,
        '  relationships',
        '    grounds @task build-on-provisional',
        '',
        '@decision self-made',
        '  meaning',
        '    says "A decision ratified by its own owner."',
        '  work',
        '    title "Self made"',
        '    status made',
        '    owner "Alice"',
        '  decision',
        '    question "Ship?"',
        '    decider "alice"',
        '    choice "yes"',
        `    effective-revision "${'2'.repeat(64)}"`,
        '',
        '@task agent-owned',
        '  meaning',
        '    says "Task owned by worker-a."',
        '  work',
        '    title "Agent owned"',
        '    status closed',
        '    milestone @milestone m1',
        '    owner-agent @agent worker-a',
        '',
        '@task text-owned',
        '  meaning',
        '    says "Task owned by free-text owner alice."',
        '  work',
        '    title "Text owned"',
        '    status closed',
        '    milestone @milestone m1',
        '    owner "Alice"',
        '',
        '@task build-on-provisional',
        '  meaning',
        '    says "Task depending on provisional decision and agent-owned task."',
        '  work',
        '    title "Build on provisional"',
        '    status open',
        '    milestone @milestone m1',
        '  relationships',
        '    requires @decision provisional-choice',
        '    requires @task agent-owned',
        '',
      ].join('\n'),
    );
    const baseDb = database(root);
    put(
      root,
      '.ia/src/self-evidence.ia',
      [
        '#! ia 1.0',
        '',
        obs(
          'agent-self',
          '@task agent-owned',
          baseDb.get(id('task', 'agent-owned'))!.digest,
          'agent-system/binding/agent/worker-a',
          'worker-a',
        ),
        obs('text-self', '@task text-owned', baseDb.get(id('task', 'text-owned'))!.digest, null, 'alice'),
      ].join('\n'),
    );

    const viewOf = (): DeliveryView => {
      const db = database(root),
        got = deliveryView(db, db.resolveScope().token);
      if (!got.ok) throw new Error(`${got.code}: ${got.message}`);
      return got.view;
    };

    const before = viewOf();
    // Self-attributed evidence is reported, never satisfies verdict or ratification
    const agentTask = before.tasks.find((t) => t.identity === id('task', 'agent-owned'))!;
    expect(agentTask).toMatchObject({
      verdict: 'unblocked',
      maturity: 'provisional',
      evidence: {
        observation: id('observation', 'agent-self'),
        evaluator: 'agent-system/binding/agent/worker-a',
        attribution: 'self',
      },
    });
    expect(agentTask.line).toContain('self-attributed, does not satisfy verdict');
    expect(agentTask.states.find((s) => s.dimension === 'worked')).toMatchObject({
      value: 'observed success (self-attributed)',
    });

    const textTask = before.tasks.find((t) => t.identity === id('task', 'text-owned'))!;
    expect(textTask).toMatchObject({
      verdict: 'unblocked',
      maturity: 'provisional',
      evidence: { observation: id('observation', 'text-self'), attribution: 'self' },
    });

    // Basis lines resting on provisional records explicitly say so
    const dependent = before.tasks.find((t) => t.identity === id('task', 'build-on-provisional'))!;
    expect(dependent.verdict).toBe('blocked');
    expect(dependent.prerequisites).toEqual([
      {
        target: id('decision', 'provisional-choice'),
        word: 'decision',
        maturity: 'provisional',
        satisfied: true,
        basis: `decision ${id('decision', 'provisional-choice')} (provisional): choice recorded`,
      },
      {
        target: id('task', 'agent-owned'),
        word: 'task',
        maturity: 'provisional',
        satisfied: false,
        basis: `task ${id('task', 'agent-owned')} (provisional): exit evidence ${id('observation', 'agent-self')} is self-attributed and does not satisfy verdict`,
      },
    ]);
    // Provisional grounding decision never reports intent as 'accepted'
    expect(dependent.states.find((s) => s.dimension === 'intent')).toEqual({
      dimension: 'intent',
      value: 'provisional',
      basis: `${id('decision', 'provisional-choice')} (provisional): choice recorded, effective-revision ${'1'.repeat(64)}`,
    });

    // Self-ratified decision is explicitly reported in review
    expect(before.review).toContainEqual({
      kind: 'ratification',
      records: [id('decision', 'self-made')],
      owner: STEWARD,
      message: `${id('decision', 'self-made')} declares status made with decider alice matching work.owner Alice (self-ratified)`,
    });

    // Adding an independent observation beside the self-attributed one satisfies the verdict and ratifies the closed task
    put(
      root,
      '.ia/src/independent-evidence.ia',
      [
        '#! ia 1.0',
        '',
        obs(
          'z-agent-independent',
          '@task agent-owned',
          baseDb.get(id('task', 'agent-owned'))!.digest,
          'ia-compliance@1.1.0',
          'ia-compliance@1.1.0',
        ),
      ].join('\n'),
    );
    const after = viewOf();
    const ratifiedTask = after.tasks.find((t) => t.identity === id('task', 'agent-owned'))!;
    expect(ratifiedTask).toMatchObject({
      verdict: 'evidenced',
      maturity: 'ratified',
      evidence: {
        observation: id('observation', 'z-agent-independent'),
        evaluator: 'ia-compliance@1.1.0',
        attribution: 'other',
      },
    });
    expect(ratifiedTask.states.find((s) => s.dimension === 'worked')).toEqual({
      dimension: 'worked',
      value: 'observed success',
      basis: `${id('observation', 'z-agent-independent')}: success at the current digest`,
    });
    // Dependent task is now unblocked: agent-owned is ratified (settled), while provisional-choice stays clearly marked provisional
    const unblocked = after.tasks.find((t) => t.identity === id('task', 'build-on-provisional'))!;
    expect(unblocked.verdict).toBe('unblocked');
    expect(unblocked.prerequisites).toEqual([
      {
        target: id('decision', 'provisional-choice'),
        word: 'decision',
        maturity: 'provisional',
        satisfied: true,
        basis: `decision ${id('decision', 'provisional-choice')} (provisional): choice recorded`,
      },
      {
        target: id('task', 'agent-owned'),
        word: 'task',
        maturity: 'ratified',
        satisfied: true,
        basis: `task ${id('task', 'agent-owned')}: exit evidence ${id('observation', 'z-agent-independent')}`,
      },
    ]);
  });

  it('keeps maturity orthogonal to identity, routing and placement', () => {
    const root = workspace();
    const writeSpec = (status: 'draft' | 'accepted') =>
      put(
        root,
        '.ia/src/ortho.ia',
        `#! ia 1.0\n\n@spec ortho\n  meaning\n    says "Orthogonality check."\n  work\n    title "Ortho"\n    status ${status}\n`,
      );
    writeSpec('draft');
    const draftDb = database(root);
    const draftBody = readBody(draftDb, id('spec', 'ortho'), { read: () => new Uint8Array() });
    writeSpec('accepted');
    const acceptedDb = database(root);
    const acceptedBody = readBody(acceptedDb, id('spec', 'ortho'), { read: () => new Uint8Array() });
    if (!draftBody.ok || !acceptedBody.ok) throw new Error('Expected reads to succeed');
    expect(draftBody.body.identity).toBe(acceptedBody.body.identity);
    expect(draftBody.body.body).toBe(acceptedBody.body.body);
    expect(draftBody.body.digest).toBe(acceptedBody.body.digest);
    expect(draftBody.body.maturity).toBe('provisional');
    expect(acceptedBody.body.maturity).toBe('ratified');
  });

  it('rejects blank, alias, case-variant and unowned evaluators consistently, blocks milestone self-evidence bypass, agrees across readers and prefers ratified grounding decisions', () => {
    const root = workspace();
    put(
      root,
      '.ia/src/plan.ia',
      [
        '#! ia 1.0',
        '',
        '@workspace review-check',
        '  meaning',
        '    says "Regression workspace for Leo review findings on #454."',
        '    answers "What does review-check hold?"',
        '  composition',
        '    systems [@system work-system, @system learning-system, @system agent-system, @system workspace-system]',
        '    sources [".ia/src @authored"]',
        '',
        '@agent author-agent',
        '  meaning',
        '    says "Task author agent."',
        '    answers "Who is author-agent?"',
        '  governance',
        '    applies [task]',
        '',
        '@plan p',
        '  meaning',
        '    says "Closed plan."',
        '  work',
        '    title "P"',
        '    status closed',
        '',
        '@milestone m',
        '  meaning',
        '    says "Closed milestone."',
        '  work',
        '    title "M"',
        '    status closed',
        '    plan @plan p',
        '    exit "Done."',
        '',
        '@milestone m-empty',
        '  meaning',
        '    says "Empty milestone with owner."',
        '  work',
        '    title "Empty"',
        '    status closed',
        '    plan @plan p',
        '    owner "Leo"',
        '    exit "Verified."',
        '',
        '@task t-owned',
        '  meaning',
        '    says "Owned task."',
        '  work',
        '    title "Owned"',
        '    status closed',
        '    milestone @milestone m',
        '    owner "Leo"',
        '    owner-agent @agent author-agent',
        '',
        '@task t-unowned',
        '  meaning',
        '    says "Unowned task."',
        '  work',
        '    title "Unowned"',
        '    status closed',
        '    milestone @milestone m',
        '',
        '@decision a-draft',
        '  meaning',
        '    says "Alphabetically earlier open decision."',
        '  work',
        '    title "A draft"',
        '    status open',
        '  decision',
        '    question "Which path?"',
        '    choice "draft"',
        `    effective-revision "${'a'.repeat(64)}"`,
        '  relationships',
        '    grounds @task t-owned',
        '',
        '@decision b-final',
        '  meaning',
        '    says "Alphabetically later made decision."',
        '  work',
        '    title "B final"',
        '    status made',
        '  decision',
        '    question "Which path?"',
        '    choice "final"',
        `    effective-revision "${'b'.repeat(64)}"`,
        '  relationships',
        '    grounds @task t-owned',
        '',
      ].join('\n'),
    );

    const baseDb = database(root);
    const ownedDigest = baseDb.get(id('task', 't-owned'))!.digest;
    const unownedDigest = baseDb.get(id('task', 't-unowned'))!.digest;
    const mDigest = baseDb.get(id('milestone', 'm'))!.digest;
    const emptyDigest = baseDb.get(id('milestone', 'm-empty'))!.digest;

    // 1. Blank, whitespace, short-name, @agent-name, padded uppercase and actor-fallback evaluators must NEVER become 'other'.
    const nonQualifyingCases: readonly [string, string | null, string, 'self' | 'unknown'][] = [
      ['blank', '', 'author-agent', 'self'],
      ['spaces', '   ', 'unrelated-actor', 'unknown'],
      ['short-name', 'author-agent', 'author-agent', 'self'],
      ['at-agent', '@agent author-agent', 'author-agent', 'self'],
      ['at-agent-double-space', '@agent  author-agent', 'unrelated-actor', 'self'],
      ['at-agent-full-id', '@agent agent-system/binding/agent/author-agent', 'unrelated-actor', 'self'],
      ['upper-padded', ' AGENT-SYSTEM/BINDING/AGENT/AUTHOR-AGENT ', 'author-agent', 'self'],
      ['owner-blank-eval', '', 'Leo', 'self'],
      ['missing-eval', null, 'unrelated-actor', 'unknown'],
    ];
    for (const [label, evaluator, actor, expected] of nonQualifyingCases) {
      put(
        root,
        '.ia/src/obs.ia',
        `#! ia 1.0\n\n${obs(`obs-${label}`, '@task t-owned', ownedDigest, evaluator, actor)}`,
      );
      const db = database(root);
      const token = db.resolveScope().token;
      const view = deliveryView(db, token);
      if (!view.ok) throw new Error(view.message);
      const taskRow = view.view.tasks.find((t) => t.identity === id('task', 't-owned'))!;
      expect(taskRow.maturity, label).toBe('provisional');
      expect(taskRow.verdict, label).not.toBe('evidenced');
      expect(taskRow.evidence?.attribution, label).toBe(expected);
      const readRes = readBody(db, id('task', 't-owned'), { read: () => new Uint8Array() });
      expect(readRes.ok && readRes.body.maturity, label).toBe('provisional');
    }

    // 2. Unowned task with missing or nonblank evaluator stays 'unknown' (provisional), never 'other'.
    put(
      root,
      '.ia/src/obs.ia',
      [
        '#! ia 1.0',
        '',
        obs('unowned-blank', '@task t-unowned', unownedDigest, null, 'ci'),
        obs('unowned-named', '@task t-unowned', unownedDigest, 'ia-compliance@1.1.0', 'ci'),
      ].join('\n'),
    );
    {
      const db = database(root);
      const view = deliveryView(db, db.resolveScope().token);
      if (!view.ok) throw new Error(view.message);
      const unowned = view.view.tasks.find((t) => t.identity === id('task', 't-unowned'))!;
      expect(unowned.maturity).toBe('provisional');
      expect(unowned.evidence?.attribution).toBe('unknown');
    }

    // 3. Milestone bypass: Leo (owner of t-owned) records success on unowned milestone m and on empty milestone m-empty.
    //    Neither satisfies m or m-empty, and both surface self-attributed evidence in milestone.basis.
    put(
      root,
      '.ia/src/obs.ia',
      [
        '#! ia 1.0',
        '',
        obs('m-self', '@milestone m', mDigest, 'Leo', 'Leo'),
        obs('m-empty-self', '@milestone m-empty', emptyDigest, 'Leo', 'Leo'),
        obs('t-self', '@task t-owned', ownedDigest, 'Leo', 'Leo'),
      ].join('\n'),
    );
    {
      const db = database(root);
      const view = deliveryView(db, db.resolveScope().token);
      if (!view.ok) throw new Error(view.message);
      const mRow = view.view.milestones.find((row) => row.identity === id('milestone', 'm'))!;
      const emptyRow = view.view.milestones.find((row) => row.identity === id('milestone', 'm-empty'))!;
      expect(mRow.satisfied).toBe(false);
      expect(mRow.maturity).toBe('provisional');
      expect(mRow.basis).toContain('self-attributed');
      expect(mRow.basis).toContain('independent exit evidence missing for 2 of 2 tasks');
      expect(emptyRow.satisfied).toBe(false);
      expect(emptyRow.maturity).toBe('provisional');
      expect(emptyRow.basis).toContain('self-attributed');
      expect(emptyRow.basis).not.toContain('no task');

      // 4. Open decision a-draft never hides made decision b-final.
      const owned = view.view.tasks.find((t) => t.identity === id('task', 't-owned'))!;
      expect(owned.states.find((s) => s.dimension === 'intent')).toEqual({
        dimension: 'intent',
        value: 'accepted',
        basis: `${id('decision', 'b-final')}: choice made, effective-revision ${'b'.repeat(64)}`,
      });
    }

    // 5. All readers (readBody, deliveryView, position seated at m and seated at p, context) agree on closed milestone & plan.
    // Give t-unowned an owner so both tasks in m (and empty milestone m-empty) can be independently verified.
    put(
      root,
      '.ia/src/plan.ia',
      readFileSync(resolve(root, '.ia/src/plan.ia'), 'utf8').replace(
        '    title "Unowned"\n    status closed\n    milestone @milestone m\n',
        '    title "Unowned"\n    status closed\n    milestone @milestone m\n    owner "Leo"\n',
      ),
    );
    const readyDb = database(root);
    put(
      root,
      '.ia/src/obs.ia',
      [
        '#! ia 1.0',
        '',
        obs('t-owned-ok', '@task t-owned', readyDb.get(id('task', 't-owned'))!.digest, 'reviewer@1.0', 'reviewer'),
        obs(
          't-unowned-ok',
          '@task t-unowned',
          readyDb.get(id('task', 't-unowned'))!.digest,
          'reviewer@1.0',
          'reviewer',
        ),
        obs(
          'm-empty-ok',
          '@milestone m-empty',
          readyDb.get(id('milestone', 'm-empty'))!.digest,
          'reviewer@1.0',
          'reviewer',
        ),
      ].join('\n'),
    );
    const db = database(root);
    const within = db.resolveScope().token;
    const mId = id('milestone', 'm');
    const pId = id('plan', 'p');
    const readM = readBody(db, mId, { read: () => new Uint8Array() });
    const readP = readBody(db, pId, { read: () => new Uint8Array() });
    expect(readM.ok && readM.body.maturity).toBe('ratified');
    expect(readP.ok && readP.body.maturity).toBe('ratified');
    const nextRes = deliveryView(db, within);
    if (!nextRes.ok) throw new Error(nextRes.message);
    expect(nextRes.view.maturity).toBe('ratified');
    expect(nextRes.view.milestones.find((row) => row.identity === mId)?.maturity).toBe('ratified');
    const posAtM = position(db, within, { seat: mId, shape: 'context', phase: 'orient', depth: 1, budget: 32 });
    const posAtP = position(db, within, { seat: pId, shape: 'context', phase: 'orient', depth: 1, budget: 32 });
    expect(posAtM.maturity?.[mId]?.maturity).toBe('ratified');
    expect(posAtM.maturity?.[pId]?.maturity).toBe('ratified');
    expect(posAtP.maturity?.[mId]?.maturity).toBe('ratified');
    expect(posAtP.maturity?.[pId]?.maturity).toBe('ratified');
    const ctxRes = context(
      db,
      { within, text: 'Closed plan Closed milestone', coordinate: { phase: 'orient', primitive: 'Memory' } },
      { tokens: 50_000, records: 50 },
    );
    if (!ctxRes.ok) throw new Error(ctxRes.message);
    expect(ctxRes.packet.included.find((e) => e.identity === mId)?.maturity).toBe('ratified');
    expect(ctxRes.packet.included.find((e) => e.identity === pId)?.maturity).toBe('ratified');

    // 6. Narrowed scope cannot turn a milestone whose hidden task owner recorded the evidence into ratified (fail closed).
    put(
      root,
      '.ia/src/narrow-bypass.ia',
      [
        '#! ia 1.0',
        '',
        '@milestone m-ana',
        '  meaning',
        '    says "Closed milestone owned by Ana."',
        '  work',
        '    title "M Ana"',
        '    status closed',
        '    plan @plan p',
        '    owner "Ana"',
        '    exit "Done."',
        '',
        '@task t-leo',
        '  meaning',
        '    says "Task owned by Leo."',
        '  work',
        '    title "T Leo"',
        '    status closed',
        '    milestone @milestone m-ana',
        '    owner "Leo"',
        '',
        '@task t-owner-forms',
        '  meaning',
        '    says "Task naming agent only via work.owner."',
        '  work',
        '    title "T Owner Forms"',
        '    status closed',
        '    milestone @milestone m-ana',
        '    owner "@agent author-agent"',
        '',
      ].join('\n'),
    );
    const nbDb = database(root);
    const mAnaId = id('milestone', 'm-ana');
    const tFormsId = id('task', 't-owner-forms');
    put(
      root,
      '.ia/src/narrow-obs.ia',
      [
        '#! ia 1.0',
        '',
        obs('m-ana-by-leo', '@milestone m-ana', nbDb.get(mAnaId)!.digest, 'Leo', 'Leo'),
        obs(
          't-forms-by-full',
          '@task t-owner-forms',
          nbDb.get(tFormsId)!.digest,
          'agent-system/binding/agent/author-agent',
          'unrelated',
        ),
        obs('t-forms-by-short', '@task t-owner-forms', nbDb.get(tFormsId)!.digest, 'author-agent', 'unrelated'),
      ].join('\n'),
    );
    const fullNb = database(root);
    // Whole scope: Leo is owner of t-leo -> self, provisional; t-owner-forms matches both full and short forms -> self, provisional.
    expect(readBody(fullNb, mAnaId, { read: () => new Uint8Array() })).toMatchObject({
      ok: true,
      body: { maturity: 'provisional' },
    });
    expect(readBody(fullNb, tFormsId, { read: () => new Uint8Array() })).toMatchObject({
      ok: true,
      body: { maturity: 'provisional' },
    });
    // Narrowed scope omitting t-leo MUST fail closed (unknown attribution -> provisional), never ratified.
    const narrowToken = fullNb.resolveScope({
      identities: [pId, mAnaId, id('observation', 'm-ana-by-leo')],
    }).token;
    expect(readBody(fullNb, mAnaId, { within: narrowToken, read: () => new Uint8Array() })).toMatchObject({
      ok: true,
      body: { maturity: 'provisional' },
    });

    // 7. Distinct qualified namespaces sharing only the final segment remain independent ('other', ratified).
    put(
      root,
      '.ia/src/cross-ns.ia',
      [
        '#! ia 1.0',
        '',
        '@task t-cross-agent',
        '  meaning',
        '    says "Task owned by agent-system author-agent."',
        '  work',
        '    title "T Cross Agent"',
        '    status closed',
        '    milestone @milestone m-ana',
        '    owner-agent @agent author-agent',
        '',
        '@task t-cross-team',
        '  meaning',
        '    says "Task owned by acme/platform."',
        '  work',
        '    title "T Cross Team"',
        '    status closed',
        '    milestone @milestone m-ana',
        '    owner "acme/platform"',
        '',
      ].join('\n'),
    );
    const crossBase = database(root);
    const tCrossAgentId = id('task', 't-cross-agent');
    const tCrossTeamId = id('task', 't-cross-team');
    put(
      root,
      '.ia/src/cross-ns-obs.ia',
      [
        '#! ia 1.0',
        '',
        obs(
          't-cross-agent-ok',
          '@task t-cross-agent',
          crossBase.get(tCrossAgentId)!.digest,
          'sales-system/binding/agent/author-agent',
          'sales-system/binding/agent/author-agent',
        ),
        obs(
          't-cross-team-ok',
          '@task t-cross-team',
          crossBase.get(tCrossTeamId)!.digest,
          'globex/platform',
          'globex/platform',
        ),
      ].join('\n'),
    );
    const crossDb = database(root);
    expect(readBody(crossDb, tCrossAgentId, { read: () => new Uint8Array() })).toMatchObject({
      ok: true,
      body: { maturity: 'ratified' },
    });
    expect(readBody(crossDb, tCrossTeamId, { read: () => new Uint8Array() })).toMatchObject({
      ok: true,
      body: { maturity: 'ratified' },
    });
  });
});
