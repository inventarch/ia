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

  it('preserves root-admitted @work-kind records across phase-narrowed views even when a read-ref activates in another phase', () => {
    const root = makeWorkspace();
    const wsWithGov = WS_TEXT.replace(
      'systems [@system workspace-system, @system work-system]',
      'systems [@system workspace-system, @system work-system, @system governance-system]',
    );
    put(root, '.ia/src/workspace.ia', wsWithGov);
    put(
      root,
      '.ia/src/phase-kinds.ia',
      `
@playbook p1
  meaning
    says "Act-only playbook."
    answers "When does p1 apply?"
  activation
    activate when phase is act
  cognition
    act
      primary Decision
      Decision means "Act step."

@work-kind k1
  meaning
    says "First kind referencing act-only playbook."
    answers "What does k1 do?"
  owner
    workspace @workspace alpha
    local-id k1
  knowledge
    reads [spec]
    read-refs [@playbook p1]
    keeps [task]
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"

@work-kind k2
  meaning
    says "Supersedes k1."
    answers "What does k2 do?"
  owner
    workspace @workspace alpha
    local-id k2
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"
  relationships
    supersedes @work-kind k1

@work-kind k3
  meaning
    says "Unrelated kind."
    answers "What does k3 do?"
  owner
    workspace @workspace alpha
    local-id k3
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"
`,
    );
    const db = open(root, { cache: false });
    try {
      expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
      const expected = [
        'workspace-system/definition/work-kind/k1',
        'workspace-system/definition/work-kind/k2',
        'workspace-system/definition/work-kind/k3',
      ];
      for (const phase of ['orient', 'plan', 'act', 'learn'] as const) {
        const within = db.resolveScope({ phase }).token;
        const kinds = db
          .records({ within })
          .filter((r) => r.discriminator === 'work-kind')
          .map((r) => r.identity)
          .sort();
        expect(kinds, phase).toEqual(expected);
      }
    } finally {
      db.close();
    }
  });

  it('keeps @workspace admitted when purpose has a blank optional field and cascades a 20-link broken chain in one pass', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/workspace.ia',
      `${WS_TEXT}    avoid-when ""
`,
    );
    const chain: string[] = [
      `@work-kind chain-0
  meaning
    says "Broken chain root."
    answers "?"
  owner
    workspace @workspace alpha
    local-id chain-0
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words []
    destination "alpha"
    acceptance "ok"`,
    ];
    for (let i = 1; i <= 20; i += 1) {
      chain.push(`@work-kind chain-${i}
  meaning
    says "Chain link ${i}."
    answers "?"
  owner
    workspace @workspace alpha
    local-id chain-${i}
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"
  relationships
    supersedes @work-kind chain-${i - 1}`);
    }
    put(root, '.ia/src/work-kinds.ia', chain.join('\n\n'));
    const db = open(root, { cache: false });
    try {
      // @workspace stays admitted with an advisory warning for blank avoid-when!
      expect(db.records().some((r) => r.identity === 'workspace-system/definition/workspace/alpha')).toBe(true);
      expect(
        db.report.findings.some(
          (f) =>
            f.code === WORKSPACE_PURPOSE_CODE && f.severity === 'warning' && f.message.includes('purpose-blank-field'),
        ),
      ).toBe(true);
      // All 21 chain links are excluded cleanly.
      expect(db.records().filter((r) => r.discriminator === 'work-kind')).toEqual([]);
      expect(
        db.report.findings.filter(
          (f) => f.code === WORK_KIND_CODE && f.message.includes('invalid-supersedes-dangling'),
        ),
      ).toHaveLength(20);
    } finally {
      db.close();
    }
  });

  it('isolates a schema-refused colliding work-kind from its valid sibling and records ownerWorkspace on UnadmittedRecord', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', WS_TEXT);
    const schemaBrokenDuplicate = `
@work-kind alpha-schema-broken
  meaning
    says "Missing required delivery.acceptance while reusing author-spec."
    answers "?"
  owner
    workspace @workspace alpha
    local-id author-spec
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "alpha"
`;
    put(root, '.ia/src/work-kinds.ia', `${VALID_KIND}\n\n${schemaBrokenDuplicate}`);
    const db = open(root, { cache: false });
    try {
      // Valid sibling stays admitted; schema-refused sibling does NOT trigger a false duplicate-local-id on it.
      expect(
        db
          .records()
          .filter((r) => r.discriminator === 'work-kind')
          .map((r) => r.identity),
      ).toEqual(['workspace-system/definition/work-kind/alpha-author-spec']);
      const refusedRow = db.unadmitted.find(
        (u) => u.identity === 'workspace-system/definition/work-kind/alpha-schema-broken',
      );
      expect(refusedRow).toBeDefined();
      expect(refusedRow?.ownerWorkspace).toBe('workspace-system/definition/workspace/alpha');
    } finally {
      db.close();
    }
  });

  it('emits orphan-owner without a false work-kinds-missing warning when a kind in alpha mistypes owner.workspace as @workspace ghost', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', WS_TEXT);
    put(
      root,
      '.ia/src/work-kinds.ia',
      `@work-kind alpha-typo-owner
  meaning
    says "Mistyped workspace owner."
    answers "?"
  owner
    workspace @workspace ghost
    local-id typo-owner
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"
`,
    );
    const db = open(root, { cache: false });
    try {
      expect(
        db.report.findings.some(
          (f) => f.code === WORK_KIND_CODE && f.severity === 'error' && f.message.includes('orphan-owner'),
        ),
      ).toBe(true);
      expect(
        db.report.findings.some(
          (f) =>
            f.code === WORKSPACE_PURPOSE_CODE && f.severity === 'warning' && f.message.includes('owns no @work-kind'),
        ),
      ).toBe(false);
      const unadmitted = db.unadmitted.find(
        (u) => u.identity === 'workspace-system/definition/work-kind/alpha-typo-owner',
      );
      expect(unadmitted?.ownerWorkspace).toBe('workspace-system/definition/workspace/ghost');
    } finally {
      db.close();
    }
  });

  it('isolates a work-kind citing a schema-refused @playbook from colliding siblings and valid supersession chains, and keeps work-kinds-missing for healthy parent beside a refused child workspace', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/workspace.ia',
      WS_TEXT.replace(
        'systems [@system workspace-system, @system work-system]',
        'systems [@system workspace-system, @system work-system, @system governance-system]',
      ),
    );
    // Schema-refused @playbook (missing required cognition section)
    put(
      root,
      '.ia/src/pbad.ia',
      `@playbook pbad
  meaning
    says "Missing required cognition section."
    answers "?"
`,
    );
    const v1 = `
@work-kind alpha-v1
  meaning
    says "Valid v1."
    answers "?"
  owner
    workspace @workspace alpha
    local-id chain-v1
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"
`;
    const v2 = `
@work-kind alpha-v2
  meaning
    says "Valid v2 superseding v1."
    answers "?"
  owner
    workspace @workspace alpha
    local-id chain-v2
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"
  relationships
    supersedes @work-kind alpha-v1
`;
    const badDup = `
@work-kind alpha-bad-ref-dup
  meaning
    says "Collides with alpha-author-spec while citing refused pbad."
    answers "?"
  owner
    workspace @workspace alpha
    local-id author-spec
  knowledge
    read-refs [@playbook pbad]
    keeps []
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"
`;
    const badFork = `
@work-kind alpha-bad-ref-fork
  meaning
    says "Branches alpha-v1 while citing refused pbad."
    answers "?"
  owner
    workspace @workspace alpha
    local-id bad-ref-fork
  knowledge
    reads []
    keep-refs [@playbook pbad]
  delivery
    words [spec]
    destination "alpha"
    acceptance "ok"
  relationships
    supersedes @work-kind alpha-v1
`;
    put(root, '.ia/src/work-kinds.ia', `${VALID_KIND}\n${v1}\n${v2}\n${badDup}\n${badFork}`);
    const db = open(root, { cache: false });
    try {
      const admittedKinds = db
        .records()
        .filter((r) => r.discriminator === 'work-kind')
        .map((r) => r.identity)
        .sort();
      expect(admittedKinds).toEqual([
        'workspace-system/definition/work-kind/alpha-author-spec',
        'workspace-system/definition/work-kind/alpha-v1',
        'workspace-system/definition/work-kind/alpha-v2',
      ]);
      const refusedIds = db.unadmitted
        .map((u) => u.identity)
        .filter((id): id is string => id !== undefined)
        .sort();
      expect(refusedIds).toEqual([
        'governance-system/definition/procedure/pbad',
        'workspace-system/definition/work-kind/alpha-bad-ref-dup',
        'workspace-system/definition/work-kind/alpha-bad-ref-fork',
      ]);
    } finally {
      db.close();
    }

    // Separate workspace: refused nested `@workspace child` (two purpose sections) with its own kind under `child/`
    // must NOT silence `alpha`'s `work-kinds-missing` advisory warning!
    const root2 = makeWorkspace();
    put(root2, '.ia/src/workspace.ia', WS_TEXT);
    put(
      root2,
      '.ia/src/child/workspace.ia',
      `@workspace child
  meaning
    says "Child workspace with duplicate purpose."
    answers "?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/child @authored"]
  purpose
    says "First purpose."
  purpose
    says "Second purpose."
`,
    );
    put(
      root2,
      '.ia/src/child/wk.ia',
      `@work-kind child-k1
  meaning
    says "Child work kind."
    answers "?"
  owner
    workspace @workspace child
    local-id child-k1
  knowledge
    reads [spec]
    keeps [task]
  delivery
    words [spec]
    destination "child"
    acceptance "ok"
`,
    );
    const db2 = open(root2, { cache: false });
    try {
      expect(
        db2.report.findings.some(
          (f) =>
            f.code === WORKSPACE_PURPOSE_CODE &&
            f.severity === 'warning' &&
            f.identity === 'workspace-system/definition/workspace/alpha' &&
            f.message.includes('owns no @work-kind'),
        ),
      ).toBe(true);
    } finally {
      db2.close();
    }
  });
});
