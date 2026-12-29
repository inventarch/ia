import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORK_KIND_CODE, WORKSPACE_PURPOSE_CODE } from '@inventarch/compliance';
import { open } from '../src/index.js';

const repository = resolve(import.meta.dirname, '../../..');
const temporary: string[] = [];

function makeWorkspace(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-db-wk-'));
  temporary.push(root);
  cpSync(resolve(repository, '.ia/src/floor'), resolve(root, '.ia/src/floor'), { recursive: true });
  cpSync(resolve(repository, '.ia/src/systems'), resolve(root, '.ia/src/systems'), {
    recursive: true,
    filter: (p) => {
      if (/(?:^|[\\/])(node_modules|dist|\.git|tests)(?:[\\/]|$)/.test(p)) return false;
      return statSync(p).isDirectory() || p.endsWith('.ia');
    },
  });
  return root;
}

function put(root: string, rel: string, text: string): void {
  mkdirSync(resolve(root, rel, '..'), { recursive: true });
  writeFileSync(resolve(root, rel), `#! ia 1.0\n${text}`, 'utf8');
}

afterEach(() => {
  for (const root of temporary.splice(0)) {
    const rel = relative(resolve(tmpdir()), resolve(root));
    if (isAbsolute(rel) || !rel.startsWith('ia-db-wk-') || rel.includes('..')) {
      throw new Error('Unsafe temporary cleanup target');
    }
    rmSync(root, { recursive: true, force: true });
  }
});

const WS_TEXT = `
@workspace alpha
  meaning
    says "Alpha workspace."
    answers "What does alpha own?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src @authored"]
  purpose
    says "Maintain alpha specifications and delivery tasks."
`;

const VALID_KIND = `
@work-kind alpha-author-spec
  meaning
    says "Author an alpha specification."
    answers "Which spec ships?"
  owner
    workspace @workspace alpha
    local-id author-spec
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "alpha spec register"
    acceptance "Validated and reviewed."
`;

describe('db admission fixpoint and unadmitted plumbing for @work-kind and @workspace purpose (#152 WIR-3)', () => {
  it('excludes invalid @work-kind in fixpoint, records it in refused/unadmitted, and suppresses false work-kinds-missing warning', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', WS_TEXT);
    put(root, '.ia/src/work-kinds.ia', VALID_KIND.replace('words [spec]', 'words []'));
    const db = open(root, { cache: false });
    try {
      expect(db.records().some((r) => r.discriminator === 'work-kind')).toBe(false);
      expect(db.refused.some((r) => r.identity.endsWith('/alpha-author-spec'))).toBe(true);
      expect(db.unadmitted.some((u) => u.word === 'work-kind' && u.finding.code === WORK_KIND_CODE)).toBe(true);
      expect(db.report.findings.some((f) => f.code === WORK_KIND_CODE && f.severity === 'error')).toBe(true);
      // Because alpha has an unadmitted @work-kind, WORKSPACE-PURPOSE does NOT misfire work-kinds-missing.
      expect(
        db.report.findings.some((f) => f.code === WORKSPACE_PURPOSE_CODE && f.message.includes('work-kinds-missing')),
      ).toBe(false);

      // Repairing the rejected revision admits cleanly on refresh with zero work-kind/purpose findings.
      put(root, '.ia/src/work-kinds.ia', VALID_KIND);
      db.refresh();
      expect(db.records().some((r) => r.identity === 'workspace-system/definition/work-kind/alpha-author-spec')).toBe(
        true,
      );
      expect(db.report.findings.filter((f) => f.code === WORK_KIND_CODE || f.code === WORKSPACE_PURPOSE_CODE)).toEqual(
        [],
      );
    } finally {
      db.close();
    }
  });

  it('excludes BOTH colliding duplicate (owner, local-id) siblings simultaneously and does not hide healthy siblings', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', WS_TEXT);
    const healthySibling = `
@work-kind alpha-review-change
  meaning
    says "Review an alpha change."
    answers "Which findings?"
  owner
    workspace @workspace alpha
    local-id review-change
  knowledge
    reads [decision]
    keeps [task]
  delivery
    words [decision]
    destination "alpha review"
    acceptance "Cites decision."
`;
    const dupCopy = VALID_KIND.replace('@work-kind alpha-author-spec', '@work-kind alpha-author-spec-2');
    put(root, '.ia/src/work-kinds.ia', `${VALID_KIND}\n${dupCopy}\n${healthySibling}`);
    const db = open(root, { cache: false });
    try {
      const admittedIds = db
        .records()
        .filter((r) => r.discriminator === 'work-kind')
        .map((r) => r.identity);
      // Neither colliding sibling survives; healthy sibling stays visible.
      expect(admittedIds).toEqual(['workspace-system/definition/work-kind/alpha-review-change']);
      const dupErrors = db.report.findings.filter(
        (f) => f.code === WORK_KIND_CODE && f.message.includes('duplicate-local-id'),
      );
      expect(dupErrors.map((f) => f.identity).sort()).toEqual([
        'workspace-system/definition/work-kind/alpha-author-spec',
        'workspace-system/definition/work-kind/alpha-author-spec-2',
      ]);
    } finally {
      db.close();
    }
  });

  it('excludes duplicate-purpose @workspace and cascades supersedes refusal across fixpoint iterations', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/workspace.ia',
      `${WS_TEXT}
  purpose
    says "Duplicate purpose block."
`,
    );
    const dbDup = open(root, { cache: false });
    try {
      expect(dbDup.records().some((r) => r.identity === 'workspace-system/definition/workspace/alpha')).toBe(false);
      expect(
        dbDup.report.findings.some((f) => f.code === WORK_KIND_CODE && f.message.includes('duplicate-purpose')),
      ).toBe(true);
    } finally {
      dbDup.close();
    }

    // Supersede cascade: v1 fails delivery, so v2 superseding v1 is caught as dangling in fixpoint pass 2.
    put(root, '.ia/src/workspace.ia', WS_TEXT);
    const badV1 = VALID_KIND.replace('@work-kind alpha-author-spec', '@work-kind alpha-author-spec-v1')
      .replace('local-id author-spec', 'local-id author-spec-v1')
      .replace('words [spec]', 'words []');
    const v2 = `${VALID_KIND}
  relationships
    supersedes @work-kind alpha-author-spec-v1
`;
    put(root, '.ia/src/work-kinds.ia', `${badV1}\n${v2}`);
    const dbCascade = open(root, { cache: false });
    try {
      expect(dbCascade.records().some((r) => r.discriminator === 'work-kind')).toBe(false);
      expect(
        dbCascade.report.findings.some(
          (f) => f.identity?.endsWith('/alpha-author-spec') && f.message.includes('invalid-supersedes-dangling'),
        ),
      ).toBe(true);
    } finally {
      dbCascade.close();
    }
  });

  it('revalidates @work-kind words when owner composition.systems changes and refuses invalid preview drafts without mutating handle', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', WS_TEXT);
    put(root, '.ia/src/work-kinds.ia', VALID_KIND);
    const db = open(root, { cache: false });
    try {
      expect(db.records().some((r) => r.identity === 'workspace-system/definition/work-kind/alpha-author-spec')).toBe(
        true,
      );

      // Pure preview of an invalid draft refuses without mutating the live handle.
      const draft = db.preview([
        {
          path: '.ia/src/work-kinds.ia',
          text: `#! ia 1.0\n${VALID_KIND.replace('reads [spec]', 'reads [observation]')}`,
        },
      ]);
      expect(
        draft.report.findings.some((f) => f.code === WORK_KIND_CODE && f.message.includes('uncomposed-word')),
      ).toBe(true);
      expect(draft.records.some((r) => r.discriminator === 'work-kind')).toBe(false);
      // Live handle remains untouched.
      expect(db.records().some((r) => r.identity === 'workspace-system/definition/work-kind/alpha-author-spec')).toBe(
        true,
      );

      // Removing @system work-system from alpha's composition.systems breaks alpha-author-spec on refresh.
      put(
        root,
        '.ia/src/workspace.ia',
        WS_TEXT.replace(
          'systems [@system workspace-system, @system work-system]',
          'systems [@system workspace-system]',
        ),
      );
      db.refresh();
      expect(db.records().some((r) => r.discriminator === 'work-kind')).toBe(false);
      expect(db.report.findings.some((f) => f.code === WORK_KIND_CODE && f.message.includes('uncomposed-word'))).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });

  it('isolates copied workspaces across two independent roots cleanly', { timeout: 15_000 }, () => {
    const rootA = makeWorkspace();
    const rootB = makeWorkspace();
    for (const root of [rootA, rootB]) {
      put(root, '.ia/src/workspace.ia', WS_TEXT);
      put(root, '.ia/src/work-kinds.ia', VALID_KIND);
    }
    const dbA = open(rootA, { cache: false });
    const dbB = open(rootB, { cache: false });
    try {
      expect(dbA.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
      expect(dbB.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
      expect(dbA.records().some((r) => r.identity.endsWith('/alpha-author-spec'))).toBe(true);
      expect(dbB.records().some((r) => r.identity.endsWith('/alpha-author-spec'))).toBe(true);
    } finally {
      dbA.close();
      dbB.close();
    }
  });
});
