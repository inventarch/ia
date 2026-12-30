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
});
