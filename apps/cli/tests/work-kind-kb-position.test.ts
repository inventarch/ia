/**
 * WIR-9 CLI tests (`inventarch/ia#157`): `ia position --work-kind` (human `terminalSafe` rendering + `--json` Door
 * parity + conflict/refusal exits) and `ia kb {check,search,read,resolve,traverse} --work-kind` (3-tier selection
 * precedence, >100-file workspace recovery, `IA-KB-BUDGET-EXCEEDED` exit 1, zero writes).
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Door } from '@inventarch/runtime';
import { cleanup, cli, run, scratch } from './workspace-fixture.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
afterAll(cleanup);

function put(root: string, relPath: string, text: string): void {
  const target = join(root, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, 'utf8');
}

function decisionRecord(name: string, status: 'made' | 'open', source?: string, cites?: string): string {
  return [
    '#! ia 1.0',
    '',
    `@decision ${name}`,
    '  meaning',
    `    says "Decision ${name}."`,
    '  work',
    `    title "${name}"`,
    `    status ${status}`,
    ...(source === undefined ? [] : [`    source "${source}"`]),
    '  decision',
    `    question "Question for ${name}?"`,
    '    options ["a", "b"]',
    '    decider "Reviewer B"',
    '    choice "a"',
    '    rationale "Clear choice."',
    '    constraints ["Bounded."]',
    '    effective-revision "v1"',
    ...(cites === undefined ? [] : ['  relationships', `    cites ${cites}`]),
    '',
  ].join('\n');
}

const WORK_KINDS = `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Author architectural decisions for demo."
    answers "How are trade-offs recorded?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision, spec]
    keeps [decision]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Decision captures context, choice and trade-offs."
`;

let base = '';
beforeAll(async () => {
  base = resolve(scratch('wir9-cli-base'), 'demo');
  const init = await run(['init', base, '--apply', '--yes', '--host', 'none', '--json']);
  expect(init.exitCode, init.stdout).toBe(0);
  cpSync(resolve(cli, 'tests/fixtures/composition-workspace'), base, { recursive: true });
});

function workspace(edit: (root: string) => void = () => {}): string {
  const root = resolve(scratch('wir9-cli'), 'demo');
  cpSync(base, root, { recursive: true });
  const wsPath = join(root, '.ia/src/workspace.ia');
  writeFileSync(
    wsPath,
    readFileSync(wsPath, 'utf8').replace(
      '  composition\n',
      '  purpose\n    says "Own demo architecture decisions."\n  composition\n',
    ),
    'utf8',
  );
  edit(root);
  return root;
}

describe('WIR-9 CLI ia position --work-kind and ia kb --work-kind', () => {
  it('renders seated workContext on ia position --work-kind with Door parity and terminalSafe escaping', async () => {
    const ansi = 'Decide safely\u001b[31mRED\u0007';
    const root = workspace((dir) => {
      put(dir, '.ia/src/work-kinds.ia', WORK_KINDS.replace('Author architectural decisions for demo.', ansi));
      put(dir, '.ia/src/decisions/dec-made.ia', decisionRecord('dec-made', 'made'));
      put(dir, '.ia/src/decisions/dec-draft.ia', decisionRecord('dec-draft', 'open'));
      put(
        dir,
        '.ia/src/specs/spec-dep.ia',
        `#! ia 1.0\n\n@spec spec-dep\n  meaning\n    says "Accepted spec citing provisional draft."\n  work\n    title "Dep"\n    status accepted\n  relationships\n    cites @decision dec-draft\n`,
      );
    });

    const wkId = 'workspace-system/definition/work-kind/decision-draft';
    const byWorkKind = await run(['position', '--work-kind', 'demo#decision-draft', '--root', root, '--json']);
    expect(byWorkKind.exitCode, byWorkKind.stdout).toBe(0);
    const bySeat = await run(['position', '--seat', wkId, '--root', root, '--json']);
    expect(bySeat.exitCode, bySeat.stdout).toBe(0);

    const door = new Door(root, { cache: false });
    try {
      const served = door.request({ operation: 'position', params: { workKind: 'demo#decision-draft' } });
      expect(served.ok).toBe(true);
      expect(byWorkKind.stdout.trim()).toBe(
        JSON.stringify({ version: 1, ok: true, ...(served as { result: object }).result }),
      );
      expect(byWorkKind.stdout).toBe(bySeat.stdout);
    } finally {
      door.close();
    }

    const parsed = JSON.parse(byWorkKind.stdout);
    expect(parsed.body.workContext.readOnlyNotice).toBe('packet-reads-only-no-delivery-recorded');
    expect(parsed.body.workContext.capability).toEqual({ availability: 'unbound', cells: [] });
    expect(parsed.body.workContext.knowledge.resolved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          identity: 'work-system/definition/decision/dec-made',
          maturity: 'ratified',
          basisProvisional: false,
        }),
        expect.objectContaining({
          identity: 'work-system/definition/decision/dec-draft',
          maturity: 'provisional',
          basisProvisional: true,
        }),
        expect.objectContaining({
          identity: 'work-system/contract/spec/spec-dep',
          maturity: 'ratified',
          basisProvisional: true,
        }),
      ]),
    );

    // Human output renders Work context, participant-labelled authority, and escapes control chars via terminalSafe.
    const human = await run([
      'position',
      '--work-kind',
      'demo#decision-draft',
      '--root',
      root,
      '--ascii',
      '--no-color',
    ]);
    expect(human.exitCode, human.stderr).toBe(0);
    expect(human.stdout).toContain('Work context');
    expect(human.stdout).toContain('Work context knowledge');
    expect(human.stdout).toContain('basis provisional');
    expect(human.stdout).toContain('agent-system/binding/agent/');
    expect(human.stdout).toContain('read-only packet: no capability executed and no delivery recorded');
    expect(human.stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(human.stdout).toContain('\\u001b[31mRED\\u0007');

    // Mutually exclusive --seat + --work-kind refuses with exit 2 (IA-CLI-USAGE).
    const conflict = await run([
      'position',
      '--seat',
      wkId,
      '--work-kind',
      'demo#decision-draft',
      '--root',
      root,
      '--json',
    ]);
    expect(conflict.exitCode).toBe(2);
    expect(JSON.parse(conflict.stdout).code).toBe('IA-CLI-USAGE');

    // Malformed --work-kind refuses before opening root (exit 2).
    const malformed = await run(['position', '--work-kind', 'demo#Bad_Slug', '--root', root, '--json']);
    expect(malformed.exitCode).toBe(2);
    expect(JSON.parse(malformed.stdout).code).toBe('IA-RUNTIME-REQUEST-INVALID');
  });

  it('runs ia kb check/search/read/resolve/traverse --work-kind across a >100-file workspace and enforces budget/Tier 1', async () => {
    const root = workspace((dir) => {
      put(
        dir,
        '.ia/src/work-kinds.ia',
        `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Author architectural decisions."
    answers "How?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision]
    keeps [decision]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Ratified."

@work-kind all-specs
  meaning
    says "Reads every spec file."
    answers "What exceeds budget?"
  owner
    workspace @workspace demo
    local-id all-specs
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Bounded."
`,
      );
      for (let i = 0; i < 105; i++) {
        const id = `bulk-${String(i).padStart(3, '0')}`;
        put(
          dir,
          `.ia/src/specs/${id}.ia`,
          `#! ia 1.0\n\n@spec ${id}\n  meaning\n    says "Bulk ${id}."\n  work\n    title "${id}"\n    status draft\n    source "docs/${id}.md"\n`,
        );
        put(dir, `docs/${id}.md`, `Bulk doc needle ${id}`);
      }
      put(dir, '.ia/src/decisions/dec-a.ia', decisionRecord('dec-a', 'made', 'docs/dec-a.md', '@decision dec-b'));
      put(dir, 'docs/dec-a.md', 'Decision A unique needle.');
      put(dir, '.ia/src/decisions/dec-b.ia', decisionRecord('dec-b', 'open'));
    });

    const invoke = (args: string[]) => run(['kb', ...args, '--root', root, '--json']);
    const decA = 'work-system/definition/decision/dec-a';
    const decB = 'work-system/definition/decision/dec-b';

    // Tier 2 check, search, read, resolve, traverse all succeed on the 105+ file workspace!
    const checked = await invoke(['check', '--work-kind', 'demo#decision-draft']);
    expect(checked.exitCode, checked.stdout).toBe(0);
    expect(JSON.parse(checked.stdout).value).toMatchObject({
      ok: true,
      selectionOrigin: 'work-kind',
      workKind: 'workspace-system/definition/work-kind/decision-draft',
    });

    const searched = await invoke(['search', 'unique needle', '--work-kind', 'demo#decision-draft']);
    expect(searched.exitCode, searched.stdout).toBe(0);
    expect(JSON.parse(searched.stdout).value.results).toEqual([
      expect.objectContaining({ identity: decA, maturity: 'ratified' }),
    ]);

    const readRes = await invoke(['read', decA, '--work-kind', 'demo#decision-draft']);
    expect(readRes.exitCode, readRes.stdout).toBe(0);
    const readVal = JSON.parse(readRes.stdout).value;
    expect(readVal.maturity).toBe('ratified');

    put(root, 'cit.json', JSON.stringify(readVal.citation));
    const resolved = await invoke(['resolve', '--citation', 'cit.json', '--work-kind', 'demo#decision-draft']);
    expect(resolved.exitCode, resolved.stdout).toBe(0);

    const traversed = await invoke(['traverse', decA, '--work-kind', 'demo#decision-draft']);
    expect(traversed.exitCode, traversed.stdout).toBe(0);
    expect(JSON.parse(traversed.stdout).value.identities).toContain(decB);

    // Derived work-kind exceeding 100 files refuses fail-closed with IA-KB-BUDGET-EXCEEDED (exit 1).
    const overBudget = await invoke(['check', '--work-kind', 'demo#all-specs']);
    expect(overBudget.exitCode, overBudget.stdout).toBe(1);
    const overBudgetJson = JSON.parse(overBudget.stdout);
    expect(overBudgetJson).toMatchObject({
      ok: false,
      code: 'IA-KB-BUDGET-EXCEEDED',
      exit: 1,
      next: expect.stringContaining('knowledge'),
    });
    expect(overBudgetJson.message).not.toMatch(/^IA-[A-Z-]+:/);

    // Unknown work kind recommends `ia position --root <dir>` preserving `--root` when passed.
    const unknownWk = await invoke(['check', '--work-kind', 'demo#missing-kind']);
    expect(unknownWk.exitCode).toBe(1);
    expect(JSON.parse(unknownWk.stdout)).toMatchObject({
      ok: false,
      code: 'IA-KB-UNAVAILABLE',
      next: expect.stringMatching(/ia position --root /),
    });

    // Tier 1 (.ia/knowledge.json) overrides --work-kind.
    const bulk0 = 'work-system/contract/spec/bulk-000';
    put(
      root,
      '.ia/knowledge.json',
      JSON.stringify({
        format: 'ia.kb.selection.v1',
        sourceId: 'override',
        records: [bulk0],
        resources: ['docs/bulk-000.md'],
      }),
    );
    const overridden = await invoke(['check', '--work-kind', 'demo#decision-draft']);
    expect(overridden.exitCode, overridden.stdout).toBe(0);
    expect(JSON.parse(overridden.stdout).value).toMatchObject({
      ok: true,
      selectionOrigin: 'knowledge-json',
      records: 1,
    });
    expect(existsSync(join(root, '.kb'))).toBe(false);
  });

  it('renders Work context knowledge heading even when empty and guides --work-kind mismatch on resolve', async () => {
    const root = workspace((dir) => {
      put(
        dir,
        '.ia/src/work-kinds.ia',
        `#! ia 1.0

@work-kind empty-reads
  meaning
    says "Work kind with empty knowledge reads."
    answers "Does Work context knowledge still appear?"
  owner
    workspace @workspace demo
    local-id empty-reads
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Done."

@work-kind only-decisions
  meaning
    says "Reads decisions only."
    answers "How?"
  owner
    workspace @workspace demo
    local-id only-decisions
  knowledge
    reads [decision]
    keeps []
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Done."
`,
      );
      put(dir, '.ia/src/decisions/dec-x.ia', decisionRecord('dec-x', 'made'));
    });
    const human = await run(['position', '--work-kind', 'demo#empty-reads', '--root', root, '--ascii', '--no-color']);
    expect(human.exitCode, human.stderr).toBe(0);
    expect(human.stdout).toContain('Work context knowledge');
    expect(human.stdout).toContain('No resolved knowledge record.');

    // Citation captured with --work-kind fails resolve without --work-kind mentioning --work-kind.
    const decX = 'work-system/definition/decision/dec-x';
    const readWithWk = await run(['kb', 'read', decX, '--work-kind', 'demo#only-decisions', '--root', root, '--json']);
    expect(readWithWk.exitCode, readWithWk.stdout).toBe(0);
    put(root, 'wk-cit.json', JSON.stringify(JSON.parse(readWithWk.stdout).value.citation));
    const wrongResolve = await run(['kb', 'resolve', '--citation', 'wk-cit.json', '--root', root, '--json']);
    expect(wrongResolve.exitCode).toBe(3);
    expect(JSON.parse(wrongResolve.stdout)).toMatchObject({
      ok: false,
      code: 'IA-KB-SNAPSHOT-UNAVAILABLE',
      message: expect.stringContaining('--work-kind'),
    });
  });
});
