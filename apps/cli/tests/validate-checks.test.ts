/**
 * `ia validate` binds every `@check`, reports a Checks section, and records the bound checks that passed or failed as
 * runtime evidence, the one write it makes. A not-evaluated check is never a pass and records nothing; the authored
 * revision, the position packet and the host projection never move for it; and no other command writes or prunes
 * evidence. tests/equivalence.test.ts holds the two validation binaries to one result and one evidence file.
 */
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { open, readInputs } from '@inventarch/db';
import { openWorkspaceSession } from '@inventarch/distribution/services';
import { resolveCapabilities } from '../src/render.js';
import {
  checkNames,
  collectValidation,
  DEFAULT_OPTIONS,
  renderValidation,
  unverifiedConformance,
} from '../src/validate.js';
import { doctor, host, initialized, put } from './host-fixture.js';
import { cleanup, repository, run, scratch } from './workspace-fixture.js';

vi.setConfig({ testTimeout: 240_000 });
// Every node:fs export calls through; a test can make one unlink fail as a file the process may not remove would.
vi.mock('node:fs', { spy: true });
// Sessions open as they always do; a test can make the verifying one see another revision, as a concurrent edit would.
vi.mock('@inventarch/distribution/services', { spy: true });
const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
afterAll(cleanup, 120_000);

const EVIDENCE = '.ia/work/evidence',
  /** The workspace rules file `ia host claude` projects, the consumer's CLAUDE.md. */
  PROJECTED = '.claude/rules/ia-workspace.md';
/** A local check in an `ia init` workspace naming `runner`, with the text scope `scope`. */
const check = (name: string, runner: string, scope: string) => `@check ${name}
  meaning
    says "Bind ${name} for the test."
    answers "What does ${name} select?"
  check
    runs ${runner}
    scope "${scope}"
  governance
    severity blocking
`;
/** A blocking law that `checks` enforce. */
const law = (name: string, ...checks: readonly string[]) => `@law ${name}
  meaning
    says "Test law ${name}."
    answers "What does test law ${name} require?"
  governance
    severity blocking
  relationships
${checks.map((enforcing) => `    enforced-by @check ${enforcing}\n`).join('')}`;
/** A desk with the rows `seat` in its seat, before its occupant. */
const desk = (name: string, seat: readonly string[]): string =>
  [
    `@desk ${name}`,
    '  meaning',
    `    says "The ${name} desk."`,
    `    answers "What is done at the ${name} desk?"`,
    '  seat',
    ...seat.map((row) => `    ${row}`),
    '    occupant @agent demo',
    '  work',
    '    takes [observation]',
    '    gives [task]',
    '    activities ["triage context orient"]',
    '',
  ].join('\n');
const desks = (...records: readonly string[]): string => ['#! ia 1.0', '', ...records].join('\n');
const CHECKS = `#! ia 1.0

${check('demo-schema-check', 'COMP-SCHEMA', '*')}
${check('prose-check', 'COMP-SCHEMA', 'every admitted record')}
${check('typing-check', 'acme-strict-typing', 'package')}`;
/** Only built-in evaluators, so every strict reader (`ia host`, `ia capture`, `ia position`) admits the workspace too. */
const BUILT_IN = `#! ia 1.0

${check('demo-schema-check', 'COMP-SCHEMA', '*')}
${check('prose-check', 'COMP-SCHEMA', 'every admitted record')}`;
const ID = (name: string) => `compliance-system/check/gate/${name}`,
  LAW_ID = (name: string) => `governance-system/governance/law/${name}`;
const validate = async (root: string, env: Record<string, string>, ...extra: string[]) => {
  const result = await run(['validate', '--root', root, ...extra], { env });
  return { ...result, text: result.stdout.replace(/\s+/g, ' ') };
};
const json = async (root: string, env: Record<string, string>) => {
  const result = await run(['validate', '--root', root, '--json'], { env });
  return { exitCode: result.exitCode, envelope: JSON.parse(result.stdout) };
};
/** Every entry under each root and the root itself, with directory mtimes and file sizes, mtimes and digests. */
function tree(...roots: string[]): Record<string, string> {
  const entries: Record<string, string> = {};
  const describe = (path: string) => {
    const stat = statSync(path);
    return stat.isDirectory()
      ? `directory ${stat.mtimeMs}`
      : `${stat.size} ${stat.mtimeMs} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
  };
  for (const top of roots) {
    entries[top] = existsSync(top) ? describe(top) : 'absent';
    if (existsSync(top))
      for (const entry of readdirSync(top, { recursive: true, encoding: 'utf8' }))
        entries[resolve(top, entry)] = describe(resolve(top, entry));
  }
  return entries;
}
const authoredRevision = (root: string) => {
  const db = open(root, { cache: false });
  try {
    return db.authoredRevision;
  } finally {
    db.close();
  }
};

it('locates an unsafe evidence ancestor and never suggests repairing a child through its link', async () => {
  for (const linked of ['.ia/work', EVIDENCE]) {
    const { root, env } = await initialized();
    put(root, '.ia/src/checks.ia', BUILT_IN);
    const elsewhere = scratch('external-evidence');
    put(elsewhere, 'evidence/keep.ia', 'outside workspace\n');
    if (existsSync(resolve(root, '.ia/work'))) renameSync(resolve(root, '.ia/work'), resolve(root, 'saved-work'));
    mkdirSync(resolve(root, '.ia'), { recursive: true });
    if (linked === EVIDENCE) mkdirSync(resolve(root, '.ia/work'));
    symlinkSync(elsewhere, resolve(root, linked), 'junction');
    const before = tree(elsewhere);
    // Doctor is observational: it neither records evidence nor supplies a destructive evidence remedy.
    const observed = await doctor(root, env);
    expect(observed.checks.every((row) => !/delete.*work\/evidence/i.test(row.remedy ?? ''))).toBe(true);
    expect(tree(elsewhere)).toEqual(before);
    const refused = await json(root, env);
    expect(refused.exitCode).toBe(3);
    expect(refused.envelope).toMatchObject({
      code: 'IA-DB-PATH-UNSAFE',
      where: { path: linked },
      next: expect.stringContaining(`Replace only the unsafe entry ${linked}`),
    });
    expect(refused.envelope.next).toContain('without following it or deleting its target');
    expect(tree(elsewhere)).toEqual(before);
    // Only unlink the workspace entry; the external directory and every byte in it stay intact.
    rmSync(resolve(root, linked));
    mkdirSync(resolve(root, linked));
    expect((await json(root, env)).exitCode).toBe(0);
    expect(tree(elsewhere)).toEqual(before);
  }
});

it('binds every check, reports one Checks section, and records the passing one as admitted runtime evidence', async () => {
  const { root, env } = await initialized();
  // A workspace with no check keeps its report, with empty checks and nothing recorded in JSON.
  const plain = await validate(root, env);
  expect(plain.text).not.toContain('Checks');
  const before = await json(root, env);
  expect(before.envelope.checks).toEqual({ catalog: null, results: [] });
  expect(before.envelope.evidence).toEqual({ path: null, written: false, pruned: [], observations: [] });

  put(root, '.ia/src/checks.ia', CHECKS);
  const revision = authoredRevision(root),
    path = `${EVIDENCE}/${revision}.ia`,
    name = `demo-schema-check-${revision.slice(0, 12)}`;
  const { exitCode, envelope } = await json(root, env);
  expect(exitCode).toBe(0);
  const results = Object.fromEntries(envelope.checks.results.map((row: { name: string }) => [row.name, row])) as Record<
    string,
    Record<string, unknown>
  >;
  // A built-in evaluator over the whole-workspace token: bound, with the aggregate of its verdicts.
  expect(results['demo-schema-check']).toMatchObject({
    identity: ID('demo-schema-check'),
    runner: 'COMP-SCHEMA',
    scope: '*',
    status: 'bound',
    implementation: 'built-in',
    outcome: 'pass',
  });
  // A prose scope selects nothing, and an evaluator no catalog lists is unavailable: neither is a pass.
  expect(results['prose-check']).toMatchObject({ status: 'bound', outcome: 'not-evaluated', selected: 0 });
  expect(results['typing-check']).toMatchObject({
    status: 'unavailable',
    implementation: null,
    outcome: 'not-evaluated',
    reason: expect.stringContaining('no host has joined'),
  });
  // Only the passing check is recorded, as one observation of the authored revision.
  expect(envelope.evidence).toEqual({
    path,
    written: true,
    pruned: [],
    observations: [{ name, check: ID('demo-schema-check'), verdict: 'success' }],
  });
  const db = open(root, { cache: false, checks: 'structural', evidence: true });
  try {
    const observation = db.records().find((record) => record.name === name)!;
    expect(observation).toMatchObject({ discriminator: 'observation', band: 0 });
    const verdict = observation.sections
      .find((section) => section.name === 'evidence')!
      .fields.find((field) => 'key' in field && field.key === 'verdict');
    expect(verdict && 'value' in verdict && verdict.value).toMatchObject({ text: 'success' });
    expect(db.authoredRevision).toBe(revision);
    expect(db.report.findings.filter((finding) => finding.severity === 'error')).toEqual([]);
  } finally {
    db.close();
  }
  // The human report: one entry per check, its result and reason under its identity, and what was recorded.
  const human = await validate(root, env);
  expect(human.exitCode).toBe(0);
  expect(human.text).toContain(`✔ ${ID('demo-schema-check')} COMP-SCHEMA: bound, pass built-in COMP-SCHEMA: `);
  expect(human.text).toContain(
    `1 check names an evaluator that is not built in (${ID('typing-check')}): ia validate admits it to bind it, as ia preview and ia author do, but every other reader counts it as an IA-COMP-CHECK-UNKNOWN error, so ia host and ia project refuse the workspace and ia capture records it as an error; remove or replace it before ia host or ia project.`,
  );
  expect(human.text).toContain(
    `${ID('prose-check')} COMP-SCHEMA: bound, not-evaluated check.scope "every admitted record"`,
  );
  expect(human.text).toContain(`${ID('typing-check')} acme-strict-typing: unavailable, not-evaluated`);
  expect(human.text).toContain('2 checks were not evaluated; a not-evaluated check is not a pass.');
  expect(human.text).toContain(`Recorded 1 observation in ${path}, unchanged.`);
  expect(human.text).toContain('A not-evaluated result is not a pass. Supply the named evaluator to obtain one.');
});

it('leaves the authored revision, the position packet and the host projection unchanged across two validates', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/checks.ia', BUILT_IN);
  expect((await host(root, env, 'claude', '--apply', '--yes')).exitCode).toBe(0);
  const revision = authoredRevision(root),
    position = (await run(['position', '--root', root, '--json'], { env })).stdout,
    projected = readFileSync(resolve(root, PROJECTED));
  const first = await json(root, env),
    second = await json(root, env);
  expect(first.envelope.evidence).toMatchObject({ path: `${EVIDENCE}/${revision}.ia`, written: true });
  expect(second.envelope.evidence).toMatchObject({ path: `${EVIDENCE}/${revision}.ia`, written: false });
  expect(second.envelope.checks).toEqual(first.envelope.checks);
  expect(authoredRevision(root)).toBe(revision);
  expect((await run(['position', '--root', root, '--json'], { env })).stdout).toBe(position);
  expect(readFileSync(resolve(root, PROJECTED))).toEqual(projected);
  const rows = (await doctor(root, env)).checks;
  expect(rows.find((row) => row.id === 'projection-claude')).toMatchObject({
    status: 'ok',
    detail: expect.stringContaining('No drift: '),
  });
});

it('never creates or prunes evidence from doctor, capture --preview or a refused effect', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/checks.ia', BUILT_IN);
  expect((await json(root, env)).envelope.evidence.written).toBe(true);
  // An older revision's file a writer would prune, beside the current one.
  put(root, `${EVIDENCE}/${'0'.repeat(64)}.ia`, '#! ia 1.0\n');
  const home = env.IA_HOST_HOME,
    before = tree(root, home);
  for (const argv of [
    ['doctor', '--root', root],
    ['doctor', '--root', root, '--json'],
    ['capture', '--root', root, '--preview'],
    ['capture', '--root', root, '--preview', '--json'],
    // Refused effects: an initialized target, and a host this release does not project.
    ['init', root, '--apply', '--yes'],
    ['host', 'cursor', '--root', root, '--apply', '--yes'],
  ]) {
    const result = await run(argv, { env });
    expect(tree(root, home), argv.join(' ')).toEqual(before);
    if (argv[0] === 'init' || argv[0] === 'host') expect(result.exitCode, argv.join(' ')).not.toBe(0);
  }
});

it('refuses a profile before replacing current evidence or pruning stale evidence (L6-04)', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/checks.ia', `#! ia 1.0\n\n${check('demo-schema-check', 'COMP-SCHEMA', '*')}`);
  const seeded = await json(root, env);
  expect(seeded.exitCode).toBe(0);
  expect(seeded.envelope.evidence.written).toBe(true);
  const stale = seeded.envelope.evidence.path as string;

  const source = '.ia/src/workspace.ia';
  const original = readFileSync(resolve(root, source), 'utf8');
  const restricted = original.replace(
    'moves [Observation, Verification, Synthesis, Delegation, Execution]',
    'moves [Observation]',
  );
  expect(restricted).not.toBe(original);
  put(
    root,
    source,
    `${restricted}\n@agent verifier
  meaning
    says "The separate participant authorized to validate this fixture."
    answers "Who can validate?"
  governance
    applies []

@mandate verifier-mandate
  meaning
    says "Allow verification in this fixture."
    answers "Which move is allowed?"
  governance
    requires "Claim no host permission or execution from this mandate."
  authority
    participant @agent verifier
    moves [Verification]
    scope [@workspace demo]
`,
  );
  const revision = authoredRevision(root);
  const current = `${EVIDENCE}/${revision}.ia`;
  expect(current).not.toBe(stale);
  // Both are writable: a late gate can replace the current receipt and prune the older revision before refusing.
  put(root, current, '#! ia 1.0\n# stale current evidence\n');
  const old = new Date(Date.now() - 60_000);
  utimesSync(resolve(root, stale), old, old);
  const before = tree(root, env.IA_HOST_HOME);
  const refused = await validate(root, env, '--actor', 'demo', '--json');
  expect(refused.exitCode, refused.stdout).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    ok: false,
    code: 'IA-RUNTIME-MANDATE-MOVE',
    message: expect.stringContaining('validate needs Verification'),
  });
  expect(tree(root, env.IA_HOST_HOME)).toEqual(before);

  // The very same source revision does produce evidence for its authorized participant. No malformed check or
  // unwritable path masks a late-gate bug, and the old receipt really is eligible for pruning.
  const allowed = await validate(root, env, '--actor', 'verifier', '--json');
  expect(allowed.exitCode, allowed.stdout).toBe(0);
  const envelope = JSON.parse(allowed.stdout);
  expect(envelope.authoredRevision).toBe(revision);
  expect(envelope.checks.results).toContainEqual(
    expect.objectContaining({
      name: 'demo-schema-check',
      status: 'bound',
      outcome: 'pass',
    }),
  );
  expect(envelope.evidence).toMatchObject({ path: current, written: true, pruned: [stale] });
  expect(existsSync(resolve(root, stale))).toBe(false);
  expect(readFileSync(resolve(root, current), 'utf8')).not.toBe('#! ia 1.0\n# stale current evidence\n');
});

it('refuses cleanly where the evidence cannot be written, leaving what it found, and reads none from a broken .ia/work', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/checks.ia', CHECKS);
  const revision = authoredRevision(root),
    target = resolve(root, `${EVIDENCE}/${revision}.ia`),
    directory = resolve(root, EVIDENCE);
  // A stale file at this revision that the writer must replace: not admitted as evidence, so validate rewrites it.
  put(root, `${EVIDENCE}/${revision}.ia`, '#! ia 1.0\n// stale\n');
  const lock = process.platform === 'win32' ? target : directory;
  if (process.platform !== 'win32' && process.getuid?.() === 0) return;
  chmodSync(lock, process.platform === 'win32' ? 0o444 : 0o555);
  try {
    const refused = await run(['validate', '--root', root, '--json'], { env });
    expect(refused.exitCode).toBe(3);
    const body = JSON.parse(refused.stdout || refused.stderr);
    expect(body).toMatchObject({
      ok: false,
      code: 'IA-DIST-EVIDENCE-UNWRITABLE',
      next: expect.stringContaining(`Make ${EVIDENCE} writable, then run "ia validate --root`),
    });
    expect(readFileSync(target, 'utf8')).toBe('#! ia 1.0\n// stale\n');
    expect(readdirSync(directory).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  } finally {
    chmodSync(lock, process.platform === 'win32' ? 0o644 : 0o755);
  }
  expect((await json(root, env)).envelope.evidence.written).toBe(true);
  // A file where .ia/work goes: nothing is read from it, and with a passing check to record validate refuses with the
  // repair; without one, it validates as a released reader did.
  rmSync(resolve(root, '.ia/work'), { recursive: true });
  put(root, '.ia/work', 'not a directory\n');
  const blocked = await run(['validate', '--root', root, '--json'], { env });
  expect(blocked.exitCode).toBe(3);
  expect(JSON.parse(blocked.stdout || blocked.stderr)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    next: expect.stringContaining(`then run "ia validate --root`),
  });
  put(root, '.ia/src/checks.ia', `#! ia 1.0\n\n${check('prose-check', 'COMP-SCHEMA', 'every admitted record')}`);
  expect((await json(root, env)).exitCode).toBe(0);
  expect(readFileSync(resolve(root, '.ia/work'), 'utf8')).toBe('not a directory\n');
});

it('keeps one whole evidence file when several validates run at once', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/checks.ia', CHECKS);
  const main = resolve(repository, 'apps/cli/dist/main.js');
  const runs = await Promise.all(
    Array.from(
      { length: 4 },
      () =>
        new Promise<{ code: number | null; stdout: string }>((done) => {
          const child = spawn(process.execPath, [main, 'validate', '--root', root, '--json'], {
            env: { ...process.env, ...env, NODE_OPTIONS: '' },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          let stdout = '';
          child.stdout.on('data', (chunk) => (stdout += chunk));
          child.on('close', (code) => done({ code, stdout }));
        }),
    ),
  );
  for (const result of runs) expect(result.code, result.stdout).toBe(0);
  const revision = authoredRevision(root);
  expect(readdirSync(resolve(root, EVIDENCE))).toEqual([`${revision}.ia`]);
  const db = open(root, { cache: false, checks: 'structural', evidence: true });
  try {
    expect(db.records().filter((record) => record.band === 0 && record.discriminator === 'observation')).toHaveLength(
      1,
    );
  } finally {
    db.close();
  }
});

it('binds and reports from the authored view alone, so planted evidence changes nothing validate says', async () => {
  const { root, env } = await initialized();
  put(
    root,
    '.ia/src/checks.ia',
    `#! ia 1.0\n\n${check('demo-schema-check', 'COMP-SCHEMA', '*')}\n${check('consent-check', 'COMP-CONSENT', 'graph')}`,
  );
  const first = await json(root, env),
    template = readFileSync(resolve(root, first.envelope.evidence.path), 'utf8'),
    start = template.indexOf('@observation '),
    end = template.indexOf('\n\n@observation', start),
    block = template.slice(start, end < 0 ? undefined : end + 1);
  // An authored observation citing one no source authors: a dangling reference validate reports as a warning.
  put(
    root,
    '.ia/src/authored.ia',
    `#! ia 1.0\n\n${block.replace(/^@observation \S+/, '@observation authored-one').trimEnd()}\n  relationships\n    cites @observation forged-one\n`,
  );
  const before = await json(root, env),
    path = resolve(root, before.envelope.evidence.path);
  expect(before.envelope.findings.map((finding: { code: string }) => finding.code)).toContain(
    'IA-GRAPH-TARGET-MISSING',
  );
  // Planted into this authored revision's evidence file: the observation the dangling reference names, with edges.
  const planted = `${readFileSync(path, 'utf8')}\n${block.replace(/^@observation \S+/, '@observation forged-one').trimEnd()}\n  relationships\n    supersedes @check demo-schema-check\n`;
  actualFs.writeFileSync(path, planted);
  const after = await json(root, env);
  expect(after.exitCode).toBe(before.exitCode);
  for (const key of ['revision', 'authoredRevision', 'status', 'counts', 'findings', 'checks'])
    expect(after.envelope[key], key).toEqual(before.envelope[key]);
  // The revision is the evidence-free one every other reader reports for the workspace (2.0.0 readers included).
  const strict = open(root, { cache: false });
  try {
    expect(after.envelope.revision).toBe(strict.revision);
    expect(after.envelope.authoredRevision).toBe(strict.authoredRevision);
  } finally {
    strict.close();
  }
  // The writer replaces the planted file with exactly what it records.
  expect(readFileSync(path, 'utf8')).not.toContain('forged-one');
  expect(after.envelope.evidence.observations).toEqual(before.envelope.evidence.observations);
});

it('prunes best effort, so a file it may not remove never refuses validate, and records nothing when refused', async () => {
  const { root, env } = await initialized();
  const stalePath = `${EVIDENCE}/${'3'.repeat(64)}.ia`,
    stale = resolve(root, stalePath);
  put(root, stalePath, '#! ia 1.0\n');
  const undeletable = Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
  vi.mocked(unlinkSync).mockImplementation((target) => {
    if (String(target).endsWith(`${'3'.repeat(64)}.ia`)) throw undeletable;
    actualFs.unlinkSync(target);
  });
  try {
    // No check at all: nothing to record, and the stale file it may not remove is skipped.
    expect((await json(root, env)).exitCode).toBe(0);
    put(root, '.ia/src/checks.ia', BUILT_IN);
    const recorded = await json(root, env);
    expect(recorded.exitCode).toBe(0);
    expect(recorded.envelope.evidence).toMatchObject({ written: true, pruned: [] });
    // Unchanged bytes: nothing to write, and still no refusal.
    const unchanged = await json(root, env);
    expect(unchanged.exitCode).toBe(0);
    expect(unchanged.envelope.evidence).toMatchObject({ written: false, pruned: [] });
    expect(existsSync(stale)).toBe(true);
  } finally {
    vi.mocked(unlinkSync).mockImplementation(actualFs.unlinkSync);
  }
  // A refused admission records and prunes nothing.
  const evidenceBefore = readdirSync(resolve(root, EVIDENCE)).sort();
  put(root, '.ia/src/broken.ia', '#! ia 1.0\n\n@check broken-check\n  meaning\n    says "x"\n    answers "y"\n');
  const refused = await json(root, env);
  expect(refused.exitCode).toBe(1);
  expect(refused.envelope.status).toBe('refused');
  expect(refused.envelope.evidence).toEqual({ path: null, written: false, pruned: [], observations: [] });
  expect(readdirSync(resolve(root, EVIDENCE)).sort()).toEqual(evidenceBefore);
  const human = await validate(root, env);
  expect(human.text).toContain('No evidence recorded: admission was refused, so nothing is recorded or pruned.');
});

it('keeps prior times only from a file the writer itself would write', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/checks.ia', BUILT_IN);
  const first = await json(root, env),
    path = resolve(root, first.envelope.evidence.path),
    genuine = readFileSync(path, 'utf8');
  // Times in the writer's exact stamp, observed and captured together and long past, which the
  // writer would keep from a file it wrote; beside a forged reason, this file is not one it wrote.
  const planted = genuine
    .replace(/(observed|captured)-at "[^"]+"/g, '$1-at "2001-01-01T00:00:00.000Z"')
    .replace(/reason "built-in COMP-SCHEMA[^"]*"/, 'reason "planted: an auditor passed it"');
  expect(planted).not.toBe(genuine);
  actualFs.writeFileSync(path, planted);
  const second = await json(root, env);
  expect(second.envelope.evidence).toMatchObject({ written: true });
  const rewritten = readFileSync(path, 'utf8');
  expect(rewritten).not.toContain('2001-01-01');
  expect(rewritten).not.toContain('planted');
  // The writer's own file, by contrast, lends its times: a third validate writes nothing.
  expect((await json(root, env)).envelope.evidence).toMatchObject({ written: false });
});

/** A passing built-in check and a whole-workspace check that runs COMP-KERNEL. */
const KERNEL_CHECK = `#! ia 1.0

${check('demo-schema-check', 'COMP-SCHEMA', '*')}
${check('kernel-check', 'COMP-KERNEL', '*')}`;
/** The law that the kernel check enforces. */
const KERNEL_LAW = `#! ia 1.0\n\n${law('kernel-law', 'kernel-check')}`;
/** COMP-FIXTURES and COMP-KERNEL as `--verify-conformance` reports them when both were verified. */
const verified = (kernel: 'pass' | 'fail') => [
  { check: 'COMP-FIXTURES', outcome: 'pass', basis: 'verified' },
  { check: 'COMP-KERNEL', outcome: kernel, basis: 'verified' },
];
const verifying = async (root: string, env: Record<string, string>) => {
  const result = await run(['validate', '--root', root, '--verify-conformance', '--json'], { env });
  return { exitCode: result.exitCode, envelope: JSON.parse(result.stdout) };
};
/** Writes the embedded floor into the workspace as its local floor, with one byte of one `says` text changed if asked. */
function localFloor(root: string, change: boolean): void {
  const floor = readInputs(root).sources.filter((source) => source.path.startsWith('.ia/src/floor/')),
    [changed] = floor.filter((source) => source.text.includes('says "'));
  expect(floor.length).toBeGreaterThan(0);
  for (const source of floor) {
    const at = source.text.indexOf('says "') + 'says "'.length;
    put(
      root,
      source.path,
      change && source === changed
        ? source.text.slice(0, at) + (source.text[at] === 'x' ? 'y' : 'x') + source.text.slice(at + 1)
        : source.text,
    );
  }
}

it('verifies COMP-KERNEL and COMP-FIXTURES with --verify-conformance and records what a plain validate records', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/checks.ia', KERNEL_CHECK);
  put(root, '.ia/src/laws.ia', KERNEL_LAW);
  const plain = await json(root, env);
  expect(plain.exitCode).toBe(0);
  expect(plain.envelope.laws).toMatchObject([{ state: 'not-evaluated', outcome: 'not-evaluated' }]);
  expect(plain.envelope).not.toHaveProperty('conformance');
  expect(plain.envelope.reportOutcome).toBe('not-evaluated');
  const path = resolve(root, plain.envelope.evidence.path),
    bytes = readFileSync(path);
  const { exitCode, envelope } = await verifying(root, env);
  expect(exitCode).toBe(0);
  expect(envelope).toMatchObject({
    status: 'admitted',
    reportOutcome: 'pass',
    revision: plain.envelope.revision,
    authoredRevision: plain.envelope.authoredRevision,
    counts: { errors: 0, warnings: plain.envelope.counts.warnings - 2, notEvaluated: 0 },
  });
  expect(envelope.conformance.verdicts).toEqual(verified('pass'));
  expect(envelope.conformance).toMatchObject({
    profile: 'package',
    kernel: { floorDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
    fixtures: { inventoryDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
  });
  expect(envelope.conformance.fixtures.outOfProfile.map((suite: { suite: string }) => suite.suite)).toEqual([
    'HOOK',
    'RUNTIME',
    'escalation',
    'EXEC',
    'PUBLICATION',
  ]);
  // Checks are bound, and evidence recorded, from the report without verification (db D10a): the kernel check stays
  // not-evaluated, and the evidence file is the one a plain validate wrote, unchanged.
  expect(envelope.checks).toEqual(plain.envelope.checks);
  expect(envelope.checks.results.find((row: { name: string }) => row.name === 'kernel-check')).toMatchObject({
    outcome: 'not-evaluated',
  });
  // A law reads the report, which is the verified one here, in its state and in its outcome.
  expect(envelope.laws).toMatchObject([{ state: 'enforced', outcome: 'pass' }]);
  expect(envelope.evidence).toEqual({ ...plain.envelope.evidence, written: false });
  expect(readFileSync(path)).toEqual(bytes);
  const human = await validate(root, env, '--verify-conformance');
  expect(human.exitCode).toBe(0);
  expect(human.text).toContain(`✔ ${LAW_ID('kernel-law')} enforced, blocking enforced by ${ID('kernel-check')}`);
  expect(human.text).toContain('Admitted.');
  expect(human.text).toContain('Conformance ✔ COMP-FIXTURES pass, verified Inventory ');
  expect(human.text).toContain('✔ COMP-KERNEL pass, verified Floor ');
  expect(human.text).toContain(
    'Profile package, which does not run HOOK, RUNTIME, escalation, EXEC and PUBLICATION: a pass says nothing about them.',
  );
  // The kernel check is not-evaluated beside a verified pass, and says why.
  expect(human.text).toContain(
    `${ID('kernel-check')} COMP-KERNEL: bound, not-evaluated built-in COMP-KERNEL: 1 selected verdict, not-evaluated; checks bind from the report without verification, so Conformance above has the verified result`,
  );
  const unverified = (await validate(root, env)).text;
  expect(unverified).not.toContain('checks bind from the report without verification');
  expect(unverified).toContain(
    `? ${LAW_ID('kernel-law')} not evaluated, blocking enforced by ${ID('kernel-check')}, which was not evaluated`,
  );
});

it('fails a verified COMP-KERNEL for a local floor one byte away, and still records what a plain validate records', async () => {
  const embedded = await initialized(),
    exact = await initialized(),
    changed = await initialized();
  localFloor(exact.root, false);
  localFloor(changed.root, true);
  put(changed.root, '.ia/src/checks.ia', KERNEL_CHECK);
  put(changed.root, '.ia/src/laws.ia', KERNEL_LAW);
  const digest = (await verifying(embedded.root, embedded.env)).envelope.conformance.kernel.floorDigest;
  // The embedded floor's exact bytes as a local floor verify, and to the same floor digest.
  const local = await verifying(exact.root, exact.env);
  expect(local.exitCode).toBe(0);
  expect(local.envelope.conformance.verdicts).toEqual(verified('pass'));
  expect(local.envelope.conformance.kernel.floorDigest).toBe(digest);
  const plain = await json(changed.root, changed.env);
  expect(plain.exitCode).toBe(0);
  expect(plain.envelope.status).toBe('admitted');
  const path = resolve(changed.root, plain.envelope.evidence.path),
    bytes = readFileSync(path);
  const { exitCode, envelope } = await verifying(changed.root, changed.env);
  expect(exitCode).toBe(1);
  expect(envelope).toMatchObject({ status: 'refused', reportOutcome: 'fail', revision: plain.envelope.revision });
  expect(envelope.conformance.verdicts).toEqual(verified('fail'));
  expect(envelope.conformance.kernel.floorDigest).not.toBe(digest);
  expect(envelope.findings).toContainEqual(
    expect.objectContaining({ code: 'IA-COMP-FIXTURE-MISMATCH', severity: 'error', path: '.ia/src/floor' }),
  );
  // A verified failure refuses the report, never the evidence: it is the plain validate's, unchanged.
  expect(envelope.checks).toEqual(plain.envelope.checks);
  expect(envelope.evidence).toEqual({ ...plain.envelope.evidence, written: false });
  expect(readFileSync(path)).toEqual(bytes);
  expect(envelope.laws).toMatchObject([{ state: 'enforced', outcome: 'fail' }]);
  expect(envelope.laws[0]).not.toHaveProperty('breached');
  const human = await validate(changed.root, changed.env, '--verify-conformance');
  expect(human.exitCode).toBe(1);
  // No check bound without verification failed, so the law shows as the error that verification found.
  expect(human.text).toContain(
    `✖ ${LAW_ID('kernel-law')} enforced, blocking enforced by ${ID('kernel-check')}; its rule is broken`,
  );
  expect(human.text).toContain(
    'COMP-KERNEL fail, verified Kernel verification: KERNEL_DIGEST differs from regeneration',
  );
  expect(human.text).toContain(`Recorded 1 observation in ${plain.envelope.evidence.path}, unchanged.`);
  // A rerun without the flag would not verify, so the next action keeps it.
  expect(human.text).toContain('Fix the errors above and run "ia validate --verify-conformance" again.');
  // With nothing to record, it says why from the admission it records from, which verification did not refuse.
  put(changed.root, '.ia/src/checks.ia', `#! ia 1.0\n\n${check('kernel-check', 'COMP-KERNEL', '*')}`);
  const unrecorded = await validate(changed.root, changed.env, '--verify-conformance');
  expect(unrecorded.exitCode).toBe(1);
  expect(unrecorded.text).toContain('No evidence recorded: no bound check passed or failed.');
  // Beside a check that fails by warnings alone, the law still shows the error that verification found.
  put(
    changed.root,
    '.ia/src/laws.ia',
    `#! ia 1.0\n\n${law('mixed-law', 'entry-check', 'kernel-check')}\n${check('entry-check', 'DESK-ENTRY', '*')}`,
  );
  put(changed.root, '.ia/src/desks.ia', desks(desk('front', ['workspace @workspace demo'])));
  const mixed = await validate(changed.root, changed.env, '--verify-conformance');
  expect(mixed.exitCode).toBe(1);
  expect(mixed.text).toContain(`▲ ${ID('entry-check')} DESK-ENTRY: bound, fail`);
  expect(mixed.text).toContain(
    `✖ ${LAW_ID('mixed-law')} enforced, blocking enforced by ${ID('entry-check')} and ${ID('kernel-check')}; its rule is broken`,
  );
});

it('fails a verifying run under --require-verified unless COMP-KERNEL and COMP-FIXTURES are verified passes', async () => {
  const { root, env } = await initialized();
  const required = await run(['validate', '--root', root, '--verify-conformance', '--require-verified', '--json'], {
    env,
  });
  expect(required.exitCode, required.stdout).toBe(0);
  expect(JSON.parse(required.stdout).requireVerified).toEqual({ satisfied: true, unverified: [] });
  const human = await validate(root, env, '--verify-conformance', '--require-verified');
  expect(human.text).toContain('Required verified: COMP-KERNEL and COMP-FIXTURES are verified passes.');
  // The default is unchanged: no field, and the exit of a plain verifying run.
  expect(JSON.parse((await run(['validate', '--root', root, '--json'], { env })).stdout)).not.toHaveProperty(
    'requireVerified',
  );
  expect((await run(['validate', '--root', root, '--require-verified', '--json'], { env })).exitCode).toBe(2);
  // A verdict that is not a verified pass: not-evaluated, unverified, a failure, or absent.
  const view = (verdicts: { check: string; outcome: string; basis: string | null }[]) =>
    ({ conformance: { verdicts } }) as unknown as Parameters<typeof unverifiedConformance>[0];
  expect(unverifiedConformance(view(verified('pass')))).toEqual([]);
  expect(unverifiedConformance(view(verified('fail')))).toEqual(['COMP-KERNEL']);
  expect(
    unverifiedConformance(
      view([
        { check: 'COMP-FIXTURES', outcome: 'pass', basis: null },
        { check: 'COMP-KERNEL', outcome: 'not-evaluated', basis: null },
      ]),
    ),
  ).toEqual(['COMP-FIXTURES', 'COMP-KERNEL']);
  expect(unverifiedConformance({})).toEqual(['COMP-FIXTURES', 'COMP-KERNEL']);
}, 120_000);

it('points a check verification did not evaluate to the Conformance section, not to an evaluator to supply', async () => {
  const { root } = await initialized();
  const caps = resolveCapabilities({ env: {}, isTTY: false }, {}),
    flat = (text: string) => text.replace(/\s+/g, ' ');
  // Without the flag, the two not-evaluated checks ask for their evaluator.
  const plain = flat(renderValidation(collectValidation(root, null), DEFAULT_OPTIONS, caps));
  expect(plain).toContain('A not-evaluated result is not a pass. Supply the named evaluator to obtain one.');
  // A verifying view whose COMP-KERNEL verification could not evaluate, as a floor C31 cannot bind would leave it.
  const view = collectValidation(root, null, undefined, true),
    conformance = view.conformance!,
    finding = {
      code: 'IA-COMP-NOT-EVALUATED' as const,
      severity: 'warning' as const,
      path: '',
      line: 1,
      message: 'COMP-KERNEL: the floor sources are not all at floor placement',
    };
  const unverified = {
    ...view,
    outcome: 'not-evaluated' as const,
    findings: [...view.findings, finding],
    checks: checkNames([{ check: 'COMP-KERNEL', findings: [finding] }]),
    conformance: {
      profile: conformance.profile!,
      toolchain: conformance.toolchain!,
      fixtures: conformance.fixtures!,
      verdicts: [conformance.verdicts[0]!, { check: 'COMP-KERNEL', outcome: 'not-evaluated' as const, basis: null }],
    },
  };
  const rendered = flat(renderValidation(unverified, DEFAULT_OPTIONS, caps));
  expect(rendered).toContain(
    'Admission outcome: not-evaluated. Verification did not evaluate 1 checks, so this run is not a pass.',
  );
  expect(rendered).toContain(
    'COMP-KERNEL not-evaluated, not verified the floor sources are not all at floor placement',
  );
  expect(rendered.split('the Conformance section says why verification did not evaluate it.')).toHaveLength(3);
  expect(rendered).not.toContain('Supply the');
});

it('prints exactly what it printed before when --verify-conformance is absent', async () => {
  const { root, env } = await initialized();
  const { envelope } = await json(root, env);
  expect(Object.keys(envelope)).toEqual([
    'version',
    'root',
    'revision',
    'authoredRevision',
    'status',
    'reportOutcome',
    'counts',
    'findings',
    'truncated',
    'bindings',
    'checks',
    'laws',
    'evidence',
  ]);
  const human = await run(['validate', '--root', root], { env });
  expect(human.exitCode).toBe(0);
  // Only the root, the revision and the record count, which the base distribution sets, differ between machines.
  expect(
    human.stdout
      .replace(/^Workspace .*$/m, 'Workspace <root> <revision>')
      .replace(/Admitted\. \d+ records/, 'Admitted. <n> records'),
  ).toBe(
    [
      '',
      'Workspace <root> <revision>',
      '',
      '  ✔  Admitted. <n> records, 0 errors, 2 warnings.',
      '     Admission outcome: not-evaluated. No evaluator was supplied for 2 checks,',
      '     so this run is not a pass.',
      '',
      'Warnings',
      '  ▲  (whole workspace)  COMP-FIXTURES',
      '     IA-COMP-NOT-EVALUATED  matching-revision verification evidence was not',
      '     supplied',
      '  ▲  (whole workspace)  COMP-KERNEL',
      '     IA-COMP-NOT-EVALUATED  matching-revision verification evidence was not',
      '     supplied',
      '     →  Supply the evaluator each check above names, then run "ia validate"',
      '        again.',
      '',
      '→  A not-evaluated result is not a pass. Supply the named evaluator to obtain',
      '   one.',
      '',
    ].join('\n'),
  );
});

it('refuses a missing root or an unreadable source with --verify-conformance exactly as without it', async () => {
  const { root } = await initialized();
  actualFs.writeFileSync(resolve(root, '.ia/src/undecodable.ia'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  for (const [path, code] of [
    [resolve(scratch('no-workspace'), 'missing'), 'IA-DB-ROOT-INVALID'],
    [root, 'IA-DB-SOURCE-UNAVAILABLE'],
  ]) {
    const plain = await run(['validate', '--root', path!, '--json']),
      flagged = await run(['validate', '--root', path!, '--verify-conformance', '--json']);
    expect(plain.exitCode).toBe(3);
    expect(JSON.parse(plain.stdout)).toMatchObject({ ok: false, code });
    expect(flagged.exitCode).toBe(plain.exitCode);
    // The same refusal, whose next command keeps the flag where it respells the invocation.
    const { next, ...refusal } = JSON.parse(flagged.stdout),
      { next: plainNext, ...plainRefusal } = JSON.parse(plain.stdout);
    expect(refusal).toEqual(plainRefusal);
    expect(next.replace(' --verify-conformance', '')).toBe(plainNext);
  }
});

it('refuses, recording nothing, when the sources change between the validation and its verification', async () => {
  const { root, env } = await initialized();
  put(root, '.ia/src/checks.ia', BUILT_IN);
  const actual = await vi.importActual<typeof import('@inventarch/distribution/services')>(
    '@inventarch/distribution/services',
  );
  vi.mocked(openWorkspaceSession).mockImplementation((options) => {
    const session = actual.openWorkspaceSession(options);
    return options.conformance === 'verify'
      ? { ...session, validation: () => ({ ...session.validation(), revision: 'f'.repeat(64) }) }
      : session;
  });
  try {
    const { exitCode, envelope } = await verifying(root, env);
    expect(exitCode).toBe(3);
    expect(envelope).toMatchObject({
      code: 'IA-DB-SOURCE-CHANGED',
      where: { path: root },
      next: expect.stringContaining('--verify-conformance'),
    });
    expect(existsSync(resolve(root, EVIDENCE))).toBe(false);
  } finally {
    vi.mocked(openWorkspaceSession).mockRestore();
  }
  // Unchanged sources record as before.
  expect((await verifying(root, env)).envelope.evidence).toMatchObject({ written: true });
});

it('refuses, recording nothing, when a file outside the revision changes what a canon rule reads in between', async () => {
  const { root, env } = await initialized(),
    guide = '.ia/src/guide.md';
  put(
    root,
    '.ia/src/laws.ia',
    `#! ia 1.0\n\n${law('links-law', 'links-check').replace('blocking', 'advisory')}\n${check('links-check', 'CANON-TEACHING-LINKS', '*')}`,
  );
  put(root, guide, '# Guide\n');
  const actual = await vi.importActual<typeof import('@inventarch/distribution/services')>(
    '@inventarch/distribution/services',
  );
  const revisions: string[] = [];
  vi.mocked(openWorkspaceSession).mockImplementation((options) => {
    if (options.conformance === 'verify') put(root, guide, '# Guide\n\n[Missing](./missing.md)\n');
    const session = actual.openWorkspaceSession(options);
    revisions.push(session.reader.revision);
    return session;
  });
  try {
    // The check would read the guide as it was and the law as it is: one passes, the other says the rule is broken.
    const { exitCode, envelope } = await verifying(root, env);
    expect(revisions).toEqual([revisions[0], revisions[0]]);
    expect(exitCode, JSON.stringify([envelope.checks?.results, envelope.laws])).toBe(3);
    expect(envelope).toMatchObject({ code: 'IA-DB-SOURCE-CHANGED', where: { path: root } });
    expect(existsSync(resolve(root, EVIDENCE))).toBe(false);
  } finally {
    vi.mocked(openWorkspaceSession).mockRestore();
  }
  // The same broken link read by both sessions fails the check and the law alike, and refuses nothing.
  const { exitCode, envelope } = await verifying(root, env);
  expect(exitCode).toBe(0);
  expect(envelope.checks.results).toMatchObject([{ identity: ID('links-check'), outcome: 'fail', breached: true }]);
  expect(envelope.laws).toMatchObject([{ identity: LAW_ID('links-law'), outcome: 'fail', breached: true }]);
});

/** A blocking law that one check enforces: `entry-check` runs DESK-ENTRY over the whole workspace. */
const ENTRY_LAW = `#! ia 1.0\n\n${law('entry-law', 'entry-check')}\n${check('entry-check', 'DESK-ENTRY', '*')}`;
/** The last line of a run in which a check fails by warnings alone. */
const REPAIR =
  '→ Fix the warnings behind each failing check above and run "ia validate" again; a warning refuses nothing.';

it('reads a kept desk rule as a pass and a broken one as a fail, in the check, the law and the evidence, and refuses nothing', async () => {
  // The desk checks report warnings only, so a broken rule refuses nothing: the workspace is admitted and the run exits
  // 0. The check that runs the rule fails all the same, the law it enforces says so, and the evidence records a refusal.
  const { root, env } = await initialized();
  put(root, '.ia/src/laws.ia', ENTRY_LAW);
  const front = (...entry: readonly string[]) => desks(desk('front', ['workspace @workspace demo', ...entry]));
  const read = async () => {
    const { exitCode, envelope } = await json(root, env);
    expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
    const row = envelope.checks.results.find((result: { name: string }) => result.name === 'entry-check');
    const law = envelope.laws.find((status: { identity: string }) => status.identity.endsWith('/entry-law'));
    const breaches = envelope.findings
      .filter((finding: { message: string }) => finding.message.includes(': no-entry-desk: '))
      .map((finding: { severity: string }) => finding.severity);
    const recorded = envelope.evidence.observations.map((observation: { verdict: string }) => observation.verdict);
    return {
      check: [row.status, row.outcome, row.breached],
      law: [law.state, law.outcome, law.breached],
      breaches,
      recorded,
      admission: envelope.status,
    };
  };
  const admission = 'admitted';
  // No desk is declared: no desk verdict, so the check selects nothing.
  expect(await read()).toEqual({
    check: ['bound', 'not-evaluated', undefined],
    law: ['not-evaluated', 'not-evaluated', undefined],
    breaches: [],
    recorded: [],
    admission,
  });
  // Rule 2 is kept: the workspace's one desk is its entry desk.
  put(root, '.ia/src/desks.ia', front('entry'));
  expect(await read()).toEqual({
    check: ['bound', 'pass', undefined],
    law: ['enforced', 'pass', undefined],
    breaches: [],
    recorded: ['success'],
    admission,
  });
  const kept = await validate(root, env);
  expect(kept.text).toContain(`✔ ${ID('entry-check')} DESK-ENTRY: bound, pass built-in DESK-ENTRY: 1 selected verdict`);
  expect(kept.text).toContain(`✔ ${LAW_ID('entry-law')} enforced, blocking enforced by ${ID('entry-check')}`);
  expect(kept.text).not.toContain('warnings alone');
  // Rule 2 is broken: the desk is not an entry desk. The breach is listed as a warning, and nothing reads it as a pass.
  put(root, '.ia/src/desks.ia', front());
  expect(await read()).toEqual({
    check: ['bound', 'fail', true],
    // The law's check ran, so the law is enforced; its outcome says that the rule is not kept.
    law: ['enforced', 'fail', true],
    breaches: ['warning'],
    recorded: ['refusal'],
    admission,
  });
  const broken = await validate(root, env);
  expect(broken.exitCode).toBe(0);
  expect(broken.text).toContain('✔ Admitted.');
  expect(broken.text).toContain('1 check fails by warnings alone: its rule is broken, and a warning refuses nothing.');
  expect(broken.text).toContain(
    `▲ ${ID('entry-check')} DESK-ENTRY: bound, fail built-in DESK-ENTRY: 1 selected verdict, fail; its findings are warnings, which refuse nothing`,
  );
  expect(broken.text).toContain(
    `▲ ${LAW_ID('entry-law')} enforced, blocking enforced by ${ID('entry-check')}; its rule is broken`,
  );
  // The summary says that the run is not a pass; the last line names what the reader can repair.
  expect(broken.text).toContain('Admission outcome: not-evaluated.');
  expect(broken.text).toContain(REPAIR);
  // With both conformance checks verified nothing is left unevaluated, and the run still claims nothing for the rule.
  const verified = await validate(root, env, '--verify-conformance');
  expect(verified.exitCode).toBe(0);
  expect(verified.text).toContain(REPAIR.replace('ia validate', 'ia validate --verify-conformance'));
  expect(verified.text).not.toContain('Every declared structural obligation is satisfied');
  put(root, '.ia/src/desks.ia', front('entry'));
  expect((await validate(root, env, '--verify-conformance')).text).toContain(
    '→ Every declared structural obligation is satisfied at this revision.',
  );
});

it('names a broken rule where its law or its verdict is left partly unevaluated, and closes with the repair', async () => {
  const { root, env } = await initialized();
  put(
    root,
    '.ia/src/laws.ia',
    `#! ia 1.0\n\n${law('entry-law', 'entry-check', 'typing-check')}\n${check('entry-check', 'DESK-ENTRY', '*')}\n${check('typing-check', 'acme-strict-typing', 'package')}`,
  );
  const entryCheck = (envelope: { checks: { results: { name: string }[] } }) =>
    envelope.checks.results.find((result) => result.name === 'entry-check');
  // One of the law's two checks names an evaluator that is not installed, so the law as a whole is not evaluated. The
  // other check found its rule broken, and the row says so instead of saying that no check gave a result.
  put(root, '.ia/src/desks.ia', desks(desk('front', ['workspace @workspace demo'])));
  const { exitCode, envelope } = await json(root, env);
  expect(exitCode).toBe(0);
  expect(entryCheck(envelope)).toMatchObject({ outcome: 'fail', breached: true });
  expect(envelope.laws).toMatchObject([{ state: 'not-evaluated', outcome: 'fail', breached: true }]);
  const partly = await validate(root, env);
  expect(partly.text).toContain(
    `▲ ${LAW_ID('entry-law')} not evaluated, blocking enforced by ${ID('entry-check')} and ${ID('typing-check')}, not all of which were evaluated; its rule is broken`,
  );
  expect(partly.text).toContain(REPAIR);
  // With the rule kept, that check passes and the other is still not evaluated. The row denies neither.
  put(root, '.ia/src/desks.ia', desks(desk('front', ['workspace @workspace demo', 'entry'])));
  const passing = (await validate(root, env)).text;
  expect(passing).toContain(
    `? ${LAW_ID('entry-law')} not evaluated, blocking enforced by ${ID('entry-check')} and ${ID('typing-check')}, not all of which were evaluated`,
  );
  expect(passing).not.toContain('its rule is broken');
  // Two entry desks of a workspace that is not admitted: the second is a breach, and the rest is not checked here, so
  // the verdict itself is not evaluated and neither is the run, with both conformance checks verified.
  const away = (name: string) => desk(name, ['workspace @workspace elsewhere', 'entry']);
  put(root, '.ia/src/desks.ia', desks(away('back'), away('front')));
  const unchecked = await verifying(root, env);
  expect(unchecked.exitCode).toBe(0);
  expect(unchecked.envelope).toMatchObject({ status: 'admitted', reportOutcome: 'not-evaluated' });
  expect(unchecked.envelope.conformance.verdicts).toEqual(verified('pass'));
  expect(entryCheck(unchecked.envelope)).toMatchObject({ outcome: 'fail', breached: true });
  const text = (await validate(root, env, '--verify-conformance')).text;
  expect(text).toContain(REPAIR.replace('ia validate', 'ia validate --verify-conformance'));
  expect(text).not.toContain('Supply the named evaluator');
  // With the warnings filtered out of the list, the failing check and the repair are still there.
  const filtered = (await validate(root, env, '--severity', 'error')).text;
  expect(filtered).toContain(`▲ ${ID('entry-check')} DESK-ENTRY: bound, fail`);
  expect(filtered).toContain(REPAIR);
  // The one check with a result fails and is recorded, so a file where .ia/work goes refuses the run, as for any check
  // that passes or fails.
  rmSync(resolve(root, '.ia/work'), { recursive: true });
  put(root, '.ia/work', 'not a directory\n');
  const blocked = await run(['validate', '--root', root, '--json'], { env });
  expect(blocked.exitCode).toBe(3);
  expect(JSON.parse(blocked.stdout || blocked.stderr)).toMatchObject({ code: 'IA-DB-PATH-UNSAFE' });
});

it('does not say a workspace has no entry desk while a desk it declares is left out', async () => {
  // `front` sets `seat.entry` and names an agent as its workspace by mistake, and `back` sits beside it. Admission
  // refuses `front` for its schema's error, so the desk rules never read it: `back` is the one admitted desk. A desk
  // is written all the same and may be the entry desk, so the workspace is not told that it has none, and no desk
  // check claims a pass over a declaration it did not read. The rules read nothing that such a declaration wrote, so
  // the same holds however it is left out: refused for any field, tied with a second occurrence, or written in a
  // file that is refused whole.
  const { root, env } = await initialized();
  put(root, '.ia/src/laws.ia', ENTRY_LAW);
  const MORE = '.ia/src/more.ia';
  const read = async (desks: readonly string[], more?: readonly string[]) => {
    put(root, '.ia/src/desks.ia', ['#! ia 1.0', '', ...desks].join('\n'));
    if (more === undefined) rmSync(resolve(root, MORE), { force: true });
    else put(root, MORE, ['#! ia 1.0', '', ...more].join('\n'));
    const { exitCode, envelope } = await json(root, env);
    const findings: { code: string; severity: string; message: string }[] = envelope.findings;
    const row = envelope.checks.results.find((result: { name: string }) => result.name === 'entry-check');
    const law = envelope.laws.find((status: { identity: string }) => status.identity.endsWith('/entry-law'));
    return {
      exitCode,
      errors: findings.filter((finding) => finding.severity === 'error').map((finding) => finding.code),
      structure: findings
        .filter((finding) => finding.code === 'IA-COMP-WORKSPACE-STRUCTURE')
        .map((finding) => `${finding.severity} ${finding.message}`),
      outcome: row.outcome,
      law: law.state,
    };
  };
  const unchecked = (left: string) => ({
    exitCode: 1,
    structure: [
      `warning .ia/src/workspace.ia:3: not-checked-here: back sits in demo, and none of the desks read here is its entry desk; ${left} declared and not admitted here, so whether demo has exactly one entry desk is not checked here, and no pass is claimed for it.`,
    ],
    outcome: 'not-evaluated',
    law: 'not-evaluated',
  });
  const back = desk('back', ['workspace @workspace demo']);
  const front = desk('front', ['workspace @workspace demo', 'entry true']);
  expect(await read([desk('front', ['workspace @agent demo', 'entry true']), back])).toEqual({
    ...unchecked('front (.ia/src/desks.ia:3) is'),
    errors: ['IA-COMP-FIELD-REF-TARGET'],
  });
  // Refused for another field, and refused without `seat.entry`: what the declaration wrote is not read.
  for (const seat of [['workspace @workspace demo', 'entry true', 'floor 2'], ['workspace @agent demo']])
    expect(await read([desk('front', seat), back])).toMatchObject(unchecked('front (.ia/src/desks.ia:3) is'));
  // Two files declare `front`: the occurrences tie, and neither is admitted.
  expect(await read([front, back], [front])).toMatchObject(
    unchecked('front (.ia/src/desks.ia:3) and front (.ia/src/more.ia:3) are'),
  );
  // `front` shares its file with a record that does not parse: the file is refused whole.
  expect(
    await read(
      [back],
      [front, '@agent loose', '  meaning', '    says "x"', '  governance', '    applies []', '   misindented here', ''],
    ),
  ).toMatchObject(unchecked('front (.ia/src/more.ia:3) is'));
  // One file declares `front` twice: the two collide, each with its own error, and their file is refused whole.
  expect(await read([back], [front, front])).toEqual({
    ...unchecked('front (.ia/src/more.ia:3) and front (.ia/src/more.ia:16) are'),
    errors: ['IA-LANG-IDENTITY-COLLISION', 'IA-LANG-IDENTITY-COLLISION'],
  });
  // With every declaration admitted, the breach is reported again and the check fails.
  expect(await read([back])).toEqual({
    exitCode: 0,
    errors: [],
    structure: [
      'warning .ia/src/workspace.ia:3: no-entry-desk: demo declares 1 desk (back) and no entry desk; a workspace that declares desks has exactly one, the desk whose seat.entry is true.',
    ],
    outcome: 'fail',
    law: 'enforced',
  });
});
