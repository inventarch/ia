/**
 * WIR-3 CLI coverage for `IA-COMP-WORK-KIND` and `IA-COMP-WORKSPACE-PURPOSE` across `ia validate`, `ia preview`,
 * `ia author`, and `ia capture` (including `@mandate` authority for `work-kind`).
 */
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, cli, run, scratch } from './workspace-fixture.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
afterAll(cleanup);

const EMPTY = createHash('sha256').update('').digest('hex');

let base = '';
beforeAll(async () => {
  base = resolve(scratch('work-kind-cli-base'), 'demo');
  const init = await run(['init', base, '--apply', '--yes', '--host', 'none', '--json']);
  expect(init.exitCode, init.stdout).toBe(0);
  cpSync(resolve(cli, 'tests/fixtures/composition-workspace'), base, { recursive: true });
});

function workspace(edit: (root: string) => void = () => {}): string {
  const root = resolve(scratch('work-kind-cli'), 'demo');
  cpSync(base, root, { recursive: true });
  edit(root);
  return root;
}

function addPurpose(root: string, says = 'Own architecture and delivery records for the demo repository.'): void {
  const file = resolve(root, '.ia/src/workspace.ia');
  const text = readFileSync(file, 'utf8').replace('  composition\n', `  purpose\n    says "${says}"\n  composition\n`);
  writeFileSync(file, text);
}

const VALID_WORK_KINDS = `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Author architectural decisions for the demo repository."
    answers "How are technical trade-offs recorded?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision, principle]
    keeps [decision]
    read-sources [".ia/src @authored"]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Decision captures context, choice and trade-offs."

@work-kind design-note
  meaning
    says "Produce Markdown design notes for cross-cutting proposals."
    answers "How are non-record design reviews delivered?"
  owner
    workspace @workspace demo
    local-id design-note
  knowledge
    reads [decision]
    keeps []
  delivery
    artifact-type "markdown design note"
    artifact-set @artifact-set product-definition
    destination "docs/designs/"
    acceptance "Design note passes editorial review."
`;

const INVALID_WORK_KIND = `#! ia 1.0

@work-kind bad-kind
  meaning
    says "Broken work kind."
    answers "Why is this refused?"
  owner
    workspace @workspace demo
    local-id Bad-Slug
  knowledge
    reads [not-a-composed-word]
    keeps []
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Never admitted."
`;

describe('WIR-3 CLI validation, authoring and capture for workspace purpose and @work-kind', () => {
  it('surfaces advisory IA-COMP-WORKSPACE-PURPOSE warnings and actionable repair guidance on ia validate', async () => {
    const missing = workspace();
    const missingJson = await run(['validate', '--root', missing, '--json']);
    expect(missingJson.exitCode, missingJson.stdout).toBe(0);
    const missingEnv = JSON.parse(missingJson.stdout);
    expect(missingEnv.status).toBe('admitted');
    expect(missingEnv.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-COMP-WORKSPACE-PURPOSE',
        severity: 'warning',
        path: '.ia/src/workspace.ia',
        identity: 'workspace-system/definition/workspace/demo',
      }),
    );

    const missingHuman = await run(['validate', '--root', missing]);
    expect(missingHuman.exitCode).toBe(0);
    expect(missingHuman.stdout).toContain('IA-COMP-WORKSPACE-PURPOSE');
    expect(missingHuman.stdout.replace(/\s+/g, ' ')).toContain('Author a nonblank purpose section on the workspace');

    // Placeholder purpose emits purpose-placeholder warning; exit stays 0.
    const placeholder = workspace((root) => addPurpose(root, '__IA_PURPOSE_UNSET__'));
    const phJson = await run(['validate', '--root', placeholder, '--json']);
    expect(phJson.exitCode, phJson.stdout).toBe(0);
    expect(JSON.parse(phJson.stdout).findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-COMP-WORKSPACE-PURPOSE',
        severity: 'warning',
        message: expect.stringContaining('purpose-placeholder'),
      }),
    );

    // Real purpose + valid @work-kind records clears all IA-COMP-WORKSPACE-PURPOSE and IA-COMP-WORK-KIND findings.
    const complete = workspace((root) => {
      addPurpose(root);
      writeFileSync(resolve(root, '.ia/src/work-kinds.ia'), VALID_WORK_KINDS);
    });
    const okJson = await run(['validate', '--root', complete, '--json']);
    expect(okJson.exitCode, okJson.stdout).toBe(0);
    const okEnv = JSON.parse(okJson.stdout);
    expect(
      okEnv.findings.filter(
        (f: { code: string }) => f.code === 'IA-COMP-WORKSPACE-PURPOSE' || f.code === 'IA-COMP-WORK-KIND',
      ),
    ).toEqual([]);
  });

  it('refuses invalid @work-kind on ia validate with IA-COMP-WORK-KIND, source location and repair guidance', async () => {
    const root = workspace((dir) => {
      addPurpose(dir);
      writeFileSync(resolve(dir, '.ia/src/work-kinds.ia'), INVALID_WORK_KIND);
    });
    const jsonRes = await run(['validate', '--root', root, '--json']);
    expect(jsonRes.exitCode, jsonRes.stdout).toBe(1);
    const env = JSON.parse(jsonRes.stdout);
    expect(env.status).toBe('refused');
    const wkFindings = env.findings.filter((f: { code: string }) => f.code === 'IA-COMP-WORK-KIND');
    expect(wkFindings.length).toBeGreaterThanOrEqual(2);
    expect(
      wkFindings.every(
        (f: { severity: string; path: string }) => f.severity === 'error' && f.path === '.ia/src/work-kinds.ia',
      ),
    ).toBe(true);
    expect(wkFindings.some((f: { message: string }) => f.message.includes('invalid-local-id'))).toBe(true);
    expect(wkFindings.some((f: { message: string }) => f.message.includes('uncomposed-word'))).toBe(true);
    // Unadmitted @work-kind suppresses spurious work-kinds-missing warning.
    expect(env.findings.some((f: { code: string }) => f.code === 'IA-COMP-WORKSPACE-PURPOSE')).toBe(false);

    const human = await run(['validate', '--root', root]);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toContain('IA-COMP-WORK-KIND');
    expect(human.stdout.replace(/\s+/g, ' ')).toContain(
      'Fix the @work-kind or duplicate @workspace purpose finding named above',
    );
  });

  it('allows previewing and authoring a valid @work-kind under an authorized mandate and refuses invalid or forbidden ones', async () => {
    const root = workspace((dir) => addPurpose(dir));
    const args = [
      'work-kind',
      'review-decision',
      'meaning.says=Draft and review architectural decisions.',
      'meaning.answers=How are architectural decisions authored?',
      'owner.workspace=@workspace demo',
      'owner.local-id=review-decision',
      'knowledge.reads=[decision]',
      'knowledge.keeps=[decision]',
      'delivery.words=[decision]',
      'delivery.destination=.ia/src/decisions/',
      'delivery.acceptance=Reviewed by two stewards.',
    ];

    // Authorized mandate permits preview + author of @work-kind (not administrative).
    const previewRes = await run(['preview', ...args, '--root', root, '--json']);
    expect(previewRes.exitCode, previewRes.stdout).toBe(0);
    const previewBody = JSON.parse(previewRes.stdout);
    expect(previewBody).toMatchObject({
      mode: 'record',
      path: '.ia/src/work-kind.ia',
      digest: EMPTY,
      identity: 'workspace-system/definition/work-kind/review-decision',
      admitted: true,
      clean: true,
    });

    const authorRes = await run(['author', ...args, '--digest', EMPTY, '--root', root, '--json']);
    expect(authorRes.exitCode, authorRes.stdout).toBe(0);
    const authoredValidation = await run(['validate', '--root', root, '--json']);
    expect(authoredValidation.exitCode, authoredValidation.stdout).toBe(0);
    expect(
      JSON.parse(authoredValidation.stdout).findings.filter(
        (f: { code: string }) => f.code === 'IA-COMP-WORK-KIND' || f.code === 'IA-COMP-WORKSPACE-PURPOSE',
      ),
    ).toEqual([]);

    // Invalid @work-kind fails WIR-3 validation during ia preview (exit 1, admitted: false) and writes nothing.
    const badPreview = await run([
      'preview',
      'work-kind',
      'bad-slug-kind',
      'meaning.says=Bad slug.',
      'meaning.answers=Why?',
      'owner.workspace=@workspace demo',
      'owner.local-id=Bad-Slug',
      'knowledge.reads=[decision]',
      'knowledge.keeps=[]',
      'delivery.words=[decision]',
      'delivery.destination=.ia/src/',
      'delivery.acceptance=None.',
      '--root',
      root,
      '--json',
    ]);
    expect(badPreview.exitCode, badPreview.stdout).toBe(1);
    const badBody = JSON.parse(badPreview.stdout);
    expect(badBody.admitted).toBe(false);
    expect(badBody.clean).toBe(false);
    expect(badBody.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-COMP-WORK-KIND',
        severity: 'error',
        message: expect.stringContaining('invalid-local-id'),
      }),
    );

    // Mandate excluding `work-kind` refuses both preview and author with IA-RUNTIME-MANDATE-WORD.
    const restricted = workspace((dir) => {
      addPurpose(dir);
      const wsFile = resolve(dir, '.ia/src/workspace.ia');
      writeFileSync(wsFile, readFileSync(wsFile, 'utf8') + '\n    excluded-words [work-kind]\n');
    });
    const deniedPreview = await run(['preview', ...args, '--root', restricted, '--json']);
    expect(deniedPreview.exitCode, deniedPreview.stdout).not.toBe(0);
    expect(JSON.parse(deniedPreview.stdout)).toMatchObject({ ok: false, code: 'IA-RUNTIME-MANDATE-WORD' });

    const deniedAuthor = await run(['author', ...args, '--digest', EMPTY, '--root', restricted, '--json']);
    expect(deniedAuthor.exitCode, deniedAuthor.stdout).not.toBe(0);
    expect(JSON.parse(deniedAuthor.stdout)).toMatchObject({ ok: false, code: 'IA-RUNTIME-MANDATE-WORD' });
  });

  it('refuses invalid @work-kind on ia capture and admits it once repaired', async () => {
    const root = workspace((dir) => {
      addPurpose(dir);
      writeFileSync(resolve(dir, '.ia/src/work-kinds.ia'), INVALID_WORK_KIND);
    });
    const refused = await run(['capture', '--root', root, '--json']);
    expect(refused.exitCode, refused.stdout).toBe(1);
    const refusedBody = JSON.parse(refused.stdout);
    expect(refusedBody.admission.status).toBe('refused');
    expect(refusedBody.admission.errors).toBeGreaterThanOrEqual(1);
    const refusedSnap = JSON.parse(readFileSync(resolve(root, refusedBody.snapshot), 'utf8'));
    expect(refusedSnap.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'IA-COMP-WORK-KIND', severity: 'error' }),
    );

    writeFileSync(resolve(root, '.ia/src/work-kinds.ia'), VALID_WORK_KINDS);
    const admitted = await run(['capture', '--root', root, '--json']);
    expect(admitted.exitCode, admitted.stdout).toBe(0);
    const admittedBody = JSON.parse(admitted.stdout);
    expect(admittedBody.admission.status).toBe('admitted');
    const admittedSnap = JSON.parse(readFileSync(resolve(root, admittedBody.snapshot), 'utf8'));
    expect(admittedSnap.records).toContainEqual(
      expect.objectContaining({ identity: 'workspace-system/definition/work-kind/decision-draft' }),
    );
    expect(admittedSnap.records).toContainEqual(
      expect.objectContaining({ identity: 'workspace-system/definition/work-kind/design-note' }),
    );
  });

  it('keeps validate, read and capture working with advisory warnings when purpose has blank fields, and admits descendant source paths', async () => {
    const blankOpt = workspace((dir) => {
      const file = resolve(dir, '.ia/src/workspace.ia');
      const text = readFileSync(file, 'utf8').replace(
        '  composition\n',
        '  purpose\n    says "Own demo architecture."\n    avoid-when ""\n  composition\n',
      );
      writeFileSync(file, text);
      writeFileSync(
        resolve(dir, '.ia/src/work-kinds.ia'),
        VALID_WORK_KINDS.replace('read-sources [".ia/src @authored"]', 'read-sources [".ia/src/workspace.ia"]'),
      );
    });
    const valRes = await run(['validate', '--root', blankOpt, '--json']);
    expect(valRes.exitCode, valRes.stdout).toBe(0);
    const valEnv = JSON.parse(valRes.stdout);
    expect(valEnv.status).toBe('admitted');
    expect(valEnv.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-COMP-WORKSPACE-PURPOSE',
        severity: 'warning',
        message: expect.stringContaining('purpose-blank-field'),
      }),
    );
    expect(valEnv.findings.some((f: { code: string }) => f.code === 'IA-COMP-WORK-KIND')).toBe(false);

    const readRes = await run(['read', 'workspace-system/definition/workspace/demo', '--root', blankOpt, '--json']);
    expect(readRes.exitCode, readRes.stdout).toBe(0);
    const capRes = await run(['capture', '--root', blankOpt, '--json']);
    expect(capRes.exitCode, capRes.stdout).toBe(0);
  });

  it('evaluates serves.requires [git-tree] inside vs outside a git repository and renders runtime advice for host-only markers (#456 round-3)', async () => {
    const setupBinding = (dir: string, reqs: string): void => {
      addPurpose(dir);
      writeFileSync(resolve(dir, '.ia/src/work-kinds.ia'), VALID_WORK_KINDS);
      writeFileSync(
        resolve(dir, '.ia/src/binding.ia'),
        `#! ia 1.0

@playbook demo-pb
  meaning
    says "Demo playbook."
    answers "Playbook?"
  cognition
    act
      primary Decision
      Decision means "Draft decision."

@capability cap-decision
  meaning
    says "Capability serving decision-draft work."
    answers "Capability?"
  composition
    playbooks [@playbook demo-pb]
    operations []
  serves
    transforms "Draft architecture decision records."
    reads [decision, principle]
    produces-words [decision]
    requires-systems [@system work-system]
    requires [${reqs}]
  execution
    effects [read, local-write]

@execution-binding bind-decision
  meaning
    says "Bind decision-draft to cap-decision."
    answers "Binding?"
  binding
    kind work
    workspace @workspace demo
    work @work-kind decision-draft
    target @capability cap-decision
    implementation capability-v1
`,
      );
    };

    // 1. Outside a git repo: `requires [git-tree]` refuses with exit 1 and IA-COMP-WORK-COMPAT (never IA-COMP-NOT-EVALUATED).
    const noGitRoot = workspace((dir) => setupBinding(dir, 'governed, git-tree'));
    const noGitRes = await run(['validate', '--root', noGitRoot, '--json']);
    expect(noGitRes.exitCode, noGitRes.stdout).toBe(1);
    const noGitEnv = JSON.parse(noGitRes.stdout);
    expect(noGitEnv.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-COMP-WORK-COMPAT',
        severity: 'error',
        message: expect.stringContaining('requires-git-tree'),
      }),
    );
    expect(
      noGitEnv.findings.some(
        (f: { code: string; path: string }) => f.code === 'IA-COMP-NOT-EVALUATED' && f.path === '.ia/src/binding.ia',
      ),
    ).toBe(false);

    // 2. Inside a git repo (`.git` directory present): `requires [git-tree]` evaluates and passes with exit 0!
    const gitRoot = workspace((dir) => {
      mkdirSync(resolve(dir, '.git'), { recursive: true });
      setupBinding(dir, 'governed, git-tree');
    });
    const gitRes = await run(['validate', '--root', gitRoot, '--json']);
    expect(gitRes.exitCode, gitRes.stdout).toBe(0);
    const gitEnv = JSON.parse(gitRes.stdout);
    expect(gitEnv.findings.some((f: { code: string }) => f.code === 'IA-COMP-WORK-COMPAT')).toBe(false);
    expect(
      gitEnv.findings.some(
        (f: { code: string; path: string }) => f.code === 'IA-COMP-NOT-EVALUATED' && f.path === '.ia/src/binding.ia',
      ),
    ).toBe(false);

    // 3. Host-only marker (`claude`) renders dedicated runtime-activation advice instead of "Supply the evaluator".
    const hostRoot = workspace((dir) => {
      mkdirSync(resolve(dir, '.git'), { recursive: true });
      setupBinding(dir, 'governed, git-tree, claude');
    });
    const hostRes = await run(['validate', '--root', hostRoot]);
    expect(hostRes.exitCode, hostRes.stdout).toBe(0);
    expect(hostRes.stdout).toContain('runtime activation');
    const hostScopedRes = await run(['validate', '--root', hostRoot, '.ia/src/binding.ia']);
    expect(hostScopedRes.exitCode, hostScopedRes.stdout).toBe(0);
    expect(hostScopedRes.stdout).toContain('runtime activation');
    expect(hostScopedRes.stdout).not.toContain('Supply the evaluator');
  });
});
