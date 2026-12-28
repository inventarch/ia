/**
 * `ia validate` reports every law's status, enforced, pending (enforcement pending), not evaluated or suspended, and
 * what its checks read. Neither fails a run by itself; an error finding of one of those checks does.
 * tests/equivalence.test.ts holds `ia-distribution validate` to the same laws.
 */
import { afterAll, expect, it } from 'vitest';
import { initialized, put } from './host-fixture.js';
import { cleanup, run } from './workspace-fixture.js';

afterAll(cleanup, 120_000);

const law = (name: string, severity: string, enforcedBy?: string) => `@law ${name}
  meaning
    says "Test law ${name}."
    answers "What does test law ${name} require?"
  governance
    severity ${severity}
${enforcedBy === undefined ? '' : `  relationships\n    enforced-by @check ${enforcedBy}\n`}`;
const check = (name: string, runs: string) => `@check ${name}
  meaning
    says "Test check ${name}."
    answers "What does test check ${name} evaluate?"
  check
    runs ${runs}
    scope "*"
`;
const improvement = (name: string, target: string) => `@improvement ${name}
  meaning
    says "Suspend ${target}."
    answers "What does ${name} propose?"
  proposal
    target ${target}
    system governance-system
    path "x"
    before "a"
    candidate "b"
    digest "d"
    applies "now"
    verification "v"
    reversal "r"
  review
    status suspended
  publication
    status draft
  relationships
    cites @law placement-law
`;
const OFFENDING = `@spec offending-spec
  meaning
    says "A specification inside a system folder."
    answers "Which specification sits in a system folder?"
  work
    title "Offending"
    status draft
`;
const OFFENDING_PATH = '.ia/src/systems/work-system/records/offending-spec.ia';
const named = (name: string) => expect.stringMatching(new RegExp(`/${name}$`));
const json = async (root: string, env: Record<string, string>) => {
  const result = await run(['validate', '--root', root, '--json'], { env });
  return { exitCode: result.exitCode, envelope: JSON.parse(result.stdout) };
};
const text = async (root: string, env: Record<string, string>) => {
  const result = await run(['validate', '--root', root], { env });
  return { ...result, text: result.stdout.replace(/\s+/g, ' ') };
};

it('validate lists a pending law and exits 0', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/laws.ia', `#! ia 1.0\n\n${law('lonely-law', 'blocking')}`);
  const human = await text(root, env);
  expect(human.exitCode).toBe(0);
  expect(human.text).toContain('Laws');
  expect(human.text).toContain('lonely-law');
  expect(human.text).toContain('pending (enforcement pending)');
  expect(human.text).toMatch(/1 pending \(enforcement pending\)/);
});

it('validate exits 1 on a blocking canon finding and 0 when the law is suspended', async () => {
  const { root, env } = await initialized();
  put(
    root,
    '.ia/src/laws.ia',
    `#! ia 1.0\n\n${law('placement-law', 'blocking', 'placement-check')}\n${check('placement-check', 'CANON-WORK-PLACEMENT')}`,
  );
  put(root, OFFENDING_PATH, `#! ia 1.0\n\n${OFFENDING}`);
  const blocked = await json(root, env);
  expect(blocked.exitCode).toBe(1);
  expect(blocked.envelope.laws).toMatchObject([
    { identity: named('placement-law'), severity: 'blocking', state: 'enforced', outcome: 'fail' },
  ]);
  const refused = await text(root, env);
  // An error reports the breach, so the check and the law read as errors, and no line speaks of warnings alone.
  expect(refused.text).toMatch(/✖ \S+\/placement-check CANON-WORK-PLACEMENT: bound, fail built-in/);
  expect(refused.text).toMatch(/✖ \S+\/placement-law enforced, blocking enforced by \S+\/placement-check; its rule/);
  expect(refused.text).not.toMatch(/warnings alone|refuse nothing/);
  const lawIdentity = blocked.envelope.laws[0].identity as string;
  put(root, '.ia/src/suspend.ia', `#! ia 1.0\n\n${improvement('pause-placement-law', lawIdentity)}`);
  const suspended = await json(root, env);
  expect(suspended.exitCode).toBe(0);
  expect(suspended.envelope.laws).toMatchObject([
    { identity: lawIdentity, state: 'suspended', suspendedBy: named('pause-placement-law'), outcome: 'fail' },
  ]);
  expect(suspended.envelope.checks.results).toMatchObject([{ outcome: 'fail', breached: true }]);
  const canon = suspended.envelope.findings.filter((f: { code: string }) => f.code === 'IA-COMP-CANON-WORK-PLACEMENT');
  expect(canon.length).toBeGreaterThan(0);
  expect(canon.every((f: { severity: string }) => f.severity === 'warning')).toBe(true);
  expect(suspended.envelope.counts).toMatchObject({ lawsSuspended: 1 });
  const human = await text(root, env);
  expect(human.exitCode).toBe(0);
  expect(human.text).toMatch(/1 suspended/);
  // Suspending the law keeps its findings warnings. Its rule is broken all the same, and the row says so.
  expect(human.text).toMatch(
    /▲ \S+\/placement-law suspended, blocking suspended by \S+\/pause-placement-law; its findings report as warnings; its rule is broken/,
  );
  // A second law of the same check still blocks. The finding is an error again, and the suspended law's row does not
  // call it a warning.
  put(root, '.ia/src/second.ia', `#! ia 1.0\n\n${law('second-law', 'blocking', 'placement-check')}`);
  const second = await text(root, env);
  expect(second.exitCode).toBe(1);
  expect(second.text).toMatch(
    /✖ \S+\/placement-law suspended, blocking suspended by \S+\/pause-placement-law; its rule is broken/,
  );
});

it('does not say that a not-evaluated law never blocks: a canon check of a blocking law still refuses the run', async () => {
  // Both evaluators are built in, so the law blocks, and COMP-KERNEL is not evaluated without verification.
  const { root, env } = await initialized();
  put(
    root,
    '.ia/src/laws.ia',
    `#! ia 1.0\n\n${law('placement-law', 'blocking', 'placement-check').trimEnd()}\n    enforced-by @check kernel-check\n\n${check('placement-check', 'CANON-WORK-PLACEMENT')}\n${check('kernel-check', 'COMP-KERNEL')}`,
  );
  const row = (symbol: string, rest: string) =>
    new RegExp(
      `\\${symbol} \\S+/placement-law not evaluated, blocking enforced by \\S+/kernel-check and \\S+/placement-check, not all of which were evaluated${rest}`,
    );
  const kept = await text(root, env);
  expect(kept.exitCode).toBe(0);
  expect(kept.text).toMatch(row('?', ' (?!its rule)'));
  put(root, OFFENDING_PATH, `#! ia 1.0\n\n${OFFENDING}`);
  const refused = await text(root, env);
  expect(refused.exitCode).toBe(1);
  expect(refused.text).toMatch(row('✖', '; its rule is broken'));
  expect(refused.text).not.toMatch(/placement-law[^✖]*never blocks/);
});

it('json envelope carries laws and counts', async () => {
  const { root, env } = await initialized();
  put(
    root,
    '.ia/src/laws.ia',
    `#! ia 1.0\n\n${law('lonely-law', 'advisory')}\n${law('far-law', 'blocking', 'far-check')}\n${check('far-check', 'COMP-SCHEMA')}`,
  );
  const { exitCode, envelope } = await json(root, env);
  expect(exitCode).toBe(0);
  expect(envelope.laws).toEqual([
    {
      identity: named('far-law'),
      severity: 'blocking',
      state: 'enforced',
      checks: [named('far-check')],
      suspendedBy: null,
      outcome: 'pass',
    },
    {
      identity: named('lonely-law'),
      severity: 'advisory',
      state: 'pending',
      checks: [],
      suspendedBy: null,
      outcome: 'not-evaluated',
    },
  ]);
  expect(envelope.counts).toMatchObject({ lawsPending: 1, lawsSuspended: 0 });
});

it('reads a broken canon rule as a failing check and law while its law is advisory, and exits 0', async () => {
  const { root, env } = await initialized();
  put(
    root,
    '.ia/src/laws.ia',
    `#! ia 1.0\n\n${law('placement-law', 'advisory', 'placement-check')}\n${check('placement-check', 'CANON-WORK-PLACEMENT')}`,
  );
  const read = async () => {
    const { exitCode, envelope } = await json(root, env);
    const [bound] = envelope.checks.results,
      [status] = envelope.laws;
    return [exitCode, bound.outcome, bound.breached, status.state, status.outcome, envelope.evidence.observations[0]];
  };
  const observed = (verdict: string) => expect.objectContaining({ verdict });
  expect(await read()).toEqual([0, 'pass', undefined, 'enforced', 'pass', observed('success')]);
  put(root, OFFENDING_PATH, `#! ia 1.0\n\n${OFFENDING}`);
  expect(await read()).toEqual([0, 'fail', true, 'enforced', 'fail', observed('refusal')]);
});

it('says of warnings alone that they refuse nothing, also beside an error that refuses the run', async () => {
  const { root, env } = await initialized(),
    laws = `#! ia 1.0\n\n${law('placement-law', 'blocking', 'placement-check')}\n${check('placement-check', 'CANON-WORK-PLACEMENT')}\n${check('parent-check', 'WORKSPACE-PARENT')}`;
  put(root, '.ia/src/laws.ia', laws);
  put(root, OFFENDING_PATH, `#! ia 1.0\n\n${OFFENDING}`);
  // A second workspace that names no parent.
  put(
    root,
    '.ia/src/second.ia',
    '#! ia 1.0\n\n@workspace second\n  meaning\n    says "A second workspace."\n    answers "What is the second workspace?"\n  composition\n    systems [@system workspace-system]\n',
  );
  const both = await text(root, env);
  expect(both.exitCode).toBe(1);
  expect(both.text).toContain('✖ Refused.');
  expect(both.text).toContain('1 check fails by warnings alone: its rule is broken, and a warning refuses nothing.');
  expect(both.text).toMatch(/✖ \S+\/placement-check CANON-WORK-PLACEMENT: bound, fail/);
  expect(both.text).toMatch(
    /▲ \S+\/parent-check WORKSPACE-PARENT: bound, fail built-in WORKSPACE-PARENT: 1 selected verdict, fail; its findings are warnings, which refuse nothing/,
  );
  // The run is refused, so it closes with the errors, not with the warnings.
  expect(both.text).toContain('→ Fix the errors above and run "ia validate" again.');
  put(root, '.ia/src/laws.ia', `${laws}\n${check('parent-again', 'WORKSPACE-PARENT')}`);
  expect((await text(root, env)).text).toContain(
    '2 checks fail by warnings alone: their rules are broken, and a warning refuses nothing.',
  );
});

it('leaves a law unevaluated when its check selects nothing', async () => {
  const { root, env } = await initialized();
  const prose = check('placement-check', 'CANON-WORK-PLACEMENT').replace('scope "*"', 'scope "every work record"');
  put(root, '.ia/src/laws.ia', `#! ia 1.0\n\n${law('placement-law', 'advisory', 'placement-check')}\n${prose}`);
  expect((await json(root, env)).envelope.laws).toMatchObject([{ state: 'not-evaluated', outcome: 'not-evaluated' }]);
  expect((await text(root, env)).text).toMatch(
    /\? \S+\/placement-law not evaluated, advisory enforced by \S+\/placement-check, which was not evaluated/,
  );
});

it('restore and update install over a blocking canon finding, which validate still reports with exit 1', async () => {
  const { root, env } = await initialized();
  put(
    root,
    '.ia/src/laws.ia',
    `#! ia 1.0\n\n${law('placement-law', 'blocking', 'placement-check')}\n${check('placement-check', 'CANON-WORK-PLACEMENT')}`,
  );
  put(root, OFFENDING_PATH, `#! ia 1.0\n\n${OFFENDING}`);
  // A canon finding fails only validate and preview: installing never refuses on one (Task 13e ruling).
  const restore = await run(['restore', '--root', root, '--offline', '--apply', '--yes', '--json'], { env });
  expect(restore.exitCode, restore.stderr).toBe(0);
  expect(JSON.parse(restore.stdout).applied.status).toBe('installed');
  const update = await run(
    ['update', 'inventarch/language', '--to', '^3.2.1', '--root', root, '--offline', '--apply', '--yes', '--json'],
    { env },
  );
  expect(update.exitCode, update.stderr).toBe(0);
  const validated = await json(root, env);
  expect(validated.exitCode).toBe(1);
  expect(validated.envelope.findings).toContainEqual(
    expect.objectContaining({ code: 'IA-COMP-CANON-WORK-PLACEMENT', severity: 'error', path: OFFENDING_PATH }),
  );
});

it('restore still refuses a closure with a non-canon admission error', async () => {
  const { root, env } = await initialized();
  put(
    root,
    '.ia/src/bad.ia',
    `#! ia 1.0\n\n@law bad-law\n  meaning\n    says "A law whose severity is not one."\n    answers "Which law has a bad severity?"\n  governance\n    severity sideways\n`,
  );
  const restore = await run(['restore', '--root', root, '--offline', '--apply', '--yes', '--json'], { env });
  expect(restore.exitCode).toBe(3);
  const refusal = JSON.parse(restore.stdout || restore.stderr);
  expect(refusal).toMatchObject({ ok: false, code: 'IA-DIST-ADMISSION-FAILED' });
  expect(refusal.message).toContain('IA-GRAPH-DIMENSION-UNKNOWN');
});
