import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { open } from '@inventarch/db';
import { ANALYSIS_LIMITS, EditorWorkspace } from '../src/editor/index.js';
import type { EditorFinding } from '../src/editor/index.js';
import { freshInit, lawId, methodId, methodPath, playbook, put, workspace } from './workspace.js';

/** What `read` throws, or what it returns when it throws nothing. */
const thrown = (read: () => unknown): unknown => {
  try {
    return read();
  } catch (error) {
    return error;
  }
};
/** A system file whose `count` requires name a system no file declares: one finding each. */
const missing = (name: string, count: number): string =>
  `#! ia 1.0\n@system ${name}\n  provider "acme"\n  version "1.0.0"\n  requires\n` + '    - x\n'.repeat(count);
/** The findings `ia validate` reports for a file: db's report, unbounded. */
const reported = (root: string, path?: string): number => {
  const db = open(root, { cache: false });
  try {
    return db.report.findings.filter((f) => (path === undefined ? f.path.startsWith('.ia/src/') : f.path === path))
      .length;
  } finally {
    db.close();
  }
};
const MORE = / \((\d+) more; run ia validate\)$/;
/** The notes of findings left out of a workspace an unsaved buffer is in, and of a proposal's new errors. */
const UNSAVED = / \((\d+) more, with unsaved buffers\)$/,
  PROPOSED = / \((\d+) more of this proposal\)$/;

describe('public editor facade', () => {
  it('projects admitted/refused occurrences, follows references and resolves discriminator/schema navigation', () => {
    const editor = new EditorWorkspace(workspace()),
      view = editor.view();
    const record = view.records.find((r) => r.identity === methodId)!;
    expect(record.status).toBe('admitted');
    const source = editor.source(record.source.action, view.stamp),
      lines = source.text.split('\n'),
      line = lines.findIndex((l) => l.includes('@law sample-rule'));
    const definition = editor.definition(methodPath, { line, character: 14 });
    expect(definition[0]?.path).toContain('sample-rule.ia');
    expect(editor.definition(methodPath, { line: record.source.range.start.line, character: 2 })[0]?.path).toContain(
      'system.ia',
    );
    expect(editor.definition(methodPath, { line, character: 1 }, true)[0]?.path).toContain('playbook.schema.ia');
    const law = view.records.find((r) => r.identity === lawId)!;
    expect(
      editor
        .references(law.source.path, { line: law.source.range.start.line, character: 2 })
        .some((r) => r.path === methodPath),
    ).toBe(true);
    expect(editor.inspect(record.occurrence, view.stamp).cells).toHaveLength(24);
    const relationship = editor.inspect(record.occurrence, view.stamp).relationships.find((r) => r.to === lawId)!;
    expect(relationship.toSource?.path).toBe(law.source.path);
    expect(editor.source(relationship.toSource!.action, view.stamp).text).toContain('@law sample-rule');
    expect(editor.graph(record.occurrence, view.stamp).nodes.some((r) => r.identity === lawId)).toBe(true);
    editor.close();
  });
  it('returns structural containment separately from semantic edges, nodes, traversal and totals', () => {
    const root = workspace(),
      path = '.ia/src/systems/governance-system/records/outer.ia';
    const nest = (name: string): string =>
      playbook(name)
        .replace('#! ia 1.0\n', '')
        .replace(/^(?=.)/gm, '    ');
    put(
      root,
      path,
      playbook('outer-method', '  relationships\n    cites @law sample-rule\n') + '  meaning\n' + nest('nested-child'),
    );
    const editor = new EditorWorkspace(root),
      view = editor.view(),
      named = (name: string) => view.records.find((r) => r.name === name)!;
    const outer = named('outer-method'),
      child = named('nested-child');
    expect([outer.status, child.status]).toEqual(['admitted', 'admitted']);
    const graph = editor.graph(outer.occurrence, view.stamp);
    expect(graph.containment.links.map((c) => [c.parent, c.child])).toEqual([[outer.identity, child.identity]]);
    expect(graph.containment.links[0]!.source.range.start.line).toBe(child.source.range.start.line);
    expect(editor.source(graph.containment.links[0]!.source.action, view.stamp).text).toContain(
      '@playbook nested-child',
    );
    expect(graph.containment.nodes.map((n) => n.identity)).toEqual([child.identity]);
    expect(new Set(graph.nodes.map((n) => n.identity))).toEqual(new Set([outer.identity, lawId]));
    expect(graph.edges.some((e) => e.from === child.identity || e.to === child.identity)).toBe(false);
    expect(graph.totals).toEqual({ nodes: 2, edges: graph.edges.length });
    expect(graph.containment.truncated).toBe(false);
    const inner = editor.graph(child.occurrence, view.stamp, undefined, 3);
    expect(inner.nodes.map((n) => n.identity)).toEqual([child.identity]);
    expect(inner.edges).toEqual([]);
    expect(inner.containment.nodes.map((n) => n.identity)).toEqual([outer.identity]);
    expect(editor.graph(named('sample-procedure').occurrence, view.stamp).containment).toEqual({
      links: [],
      nodes: [],
      truncated: false,
    });
    editor.close();
  });
  it('completes dynamic registered words and reference targets, then invalidates stale actions', () => {
    const editor = new EditorWorkspace(workspace()),
      view = editor.view(),
      source = editor.sourceText(methodPath)!;
    editor.update([{ path: methodPath, text: '#! ia 1.0\n@pla', version: 1 }]);
    expect(editor.completions(methodPath, { line: 1, character: 4 }).map((c) => c.label)).toContain('@playbook');
    const partial = '#! ia 1.0\n@playbook sample-procedure\n  relationships\n    cites @law sam';
    editor.update([{ path: methodPath, text: partial, version: 2 }]);
    const item = editor.completions(methodPath, { line: 3, character: 18 }).find((c) => c.label === '@law sample-rule');
    expect(item).toBeDefined();
    expect(item?.range.start.character).toBe(10);
    expect(() => editor.source(view.records[0]!.source.action, view.stamp)).toThrow('view changed');
    expect(item?.documentation).toBeUndefined();
    expect(item?.citation).toEqual({ kind: 'record', identity: lawId });
    const bound = editor.stamp(),
      documentation = editor.completionDocumentation(methodPath, item!.citation!, bound);
    expect(documentation).toContain(`\`${lawId}\``);
    expect(documentation).toContain('sample-rule.ia:');
    editor.update([{ path: methodPath, text: '#! ia 1.0\n@pla', version: 3 }]);
    const word = editor.completions(methodPath, { line: 1, character: 4 }).find((c) => c.label === '@playbook')!;
    expect(word.citation).toEqual({ kind: 'word', keyword: 'playbook' });
    expect(editor.completionDocumentation(methodPath, word.citation!, editor.stamp())).toContain('Schema `playbook`');
    expect(
      editor.completionDocumentation(methodPath, { kind: 'record', identity: 'missing:record' }, editor.stamp()),
    ).toBeUndefined();
    expect(() => editor.completionDocumentation(methodPath, item!.citation!, bound)).toThrow('view changed');
    editor.update([{ path: methodPath, text: source, version: 4 }]);
    expect(editor.semanticTokens(methodPath).some((t) => t.type === 'type')).toBe(true);
    editor.close();
  });
  it('completes relationship targets from the schema edge rules written in the spelling direction', () => {
    const root = workspace(),
      schemaPath = '.ia/src/systems/governance-system/schemas/playbook.schema.ia';
    // One predicate, an inbound rule first and two outbound rules: each spelling reads only the rules of its direction.
    put(
      root,
      schemaPath,
      `${readFileSync(resolve(root, schemaPath), 'utf8').trimEnd()}\n  edges\n    may cited-by convention one-or-more\n    may cites principle one-or-more\n    may cite law one-or-more\n`,
    );
    const editor = new EditorWorkspace(root);
    const offered = (line: string, version: number): readonly string[] => {
      editor.update([
        { path: methodPath, text: `#! ia 1.0\n@playbook sample-procedure\n  relationships\n    ${line}`, version },
      ]);
      return editor.completions(methodPath, { line: 3, character: 4 + line.length }).map((c) => c.label);
    };
    expect(offered('cites @', 1)).toEqual(['@law sample-rule', '@principle sample-principle']);
    expect(offered('cite @', 2)).toEqual(['@law sample-rule', '@principle sample-principle']);
    expect(offered('cited-by @', 3)).toEqual(['@convention sample-convention']);
    editor.close();
  });
  it('reads a rule that only warnings report as broken as a fail marked breached, in the health rows and in an inspection', () => {
    const root = freshInit(),
      path = '.ia/src/second.ia',
      second = (relationships: string) =>
        `#! ia 1.0\n\n@workspace second\n  meaning\n    says "A second workspace."\n    answers "What is the second workspace?"\n  composition\n    systems [@system workspace-system]\n${relationships}`,
      read = (check: string) => {
        const editor = new EditorWorkspace(root);
        try {
          const view = editor.view(),
            record = view.records.find((r) => r.source.path === path)!,
            of = (rows: readonly { check: string }[]) => rows.filter((row) => row.check === check);
          return {
            outcome: view.outcome,
            health: of(view.health),
            checks: of(editor.inspect(record.occurrence, view.stamp).checks),
          };
        } finally {
          editor.close();
        }
      };
    put(root, path, second('  relationships\n    governed-by @workspace demo\n'));
    const kept = read('WORKSPACE-PARENT');
    expect(kept).toMatchObject({ health: [], checks: [] });
    // A workspace that names no parent breaks the parent rule, and only a warning says so: admission does not move.
    put(root, path, second(''));
    const broken = read('WORKSPACE-PARENT');
    expect(broken.health).toEqual([{ check: 'WORKSPACE-PARENT', outcome: 'fail', breached: true }]);
    expect(broken.checks).toEqual([
      {
        check: 'WORKSPACE-PARENT',
        outcome: 'fail',
        breached: true,
        messages: [expect.stringContaining('dangling-parent')],
      },
    ]);
    expect(broken.outcome).toBe(kept.outcome);
    // A link to an ancestor breaks the link rule, and a link to a workspace that is not here cannot be checked. The
    // verdict itself is then not evaluated, and its rule is broken all the same.
    put(
      root,
      path,
      second(
        '  relationships\n    governed-by @workspace demo\n    implements @workspace demo\n    implements @workspace elsewhere\n',
      ),
    );
    const mixed = { check: 'WORKSPACE-LINKS', outcome: 'fail', breached: true };
    expect(read('WORKSPACE-LINKS')).toMatchObject({ health: [mixed], checks: [mixed] });
    // A check that fails by an error is a plain fail, and one that was not evaluated is listed as such.
    put(root, path, second('').replace('    answers "What is the second workspace?"\n', ''));
    const editor = new EditorWorkspace(root);
    try {
      const { health } = editor.view();
      expect(health).toContainEqual({ check: 'COMP-SCHEMA', outcome: 'fail' });
      expect(health).toContainEqual({ check: 'COMP-KERNEL', outcome: 'not-evaluated' });
      expect(health.filter((row) => row.outcome === 'pass')).toEqual([]);
    } finally {
      editor.close();
    }
  });
  it('admits a create-only proposal despite unrelated baseline errors, and rejects loss, aliases and authority changes', () => {
    const root = workspace();
    put(root, '.ia/src/broken.ia', '#! ia 9.0\n');
    const editor = new EditorWorkspace(root),
      stamp = editor.stamp(),
      file = { path: '.ia/src/systems/governance-system/records/fresh-method.ia', text: playbook('fresh-method') };
    const allowed = editor.validateProposal([file], stamp);
    expect(allowed.messages).toEqual([]);
    expect(allowed.allowed).toBe(true);
    expect(editor.validateProposal([{ ...file, text: playbook('sample-procedure') }], stamp).allowed).toBe(false);
    expect(editor.validateProposal([{ ...file, path: methodPath }], stamp).allowed).toBe(false);
    expect(
      editor.validateProposal([{ ...file, path: '.ia/src/systems/governance-system/records/CON.ia' }], stamp).allowed,
    ).toBe(false);
    expect(editor.validateProposal([{ ...file, text: '#! ia 1.0\n@schema fresh\n' }], stamp).allowed).toBe(false);
    editor.close();
  });
});
describe('bounded editor analysis', () => {
  it('reports at most 1,000 findings of a file, the last naming how many more ia validate reports', () => {
    const root = workspace(null),
      path = '.ia/src/bad.ia';
    put(root, path, missing('s0', 17_000));
    const total = reported(root, path),
      editor = new EditorWorkspace(root);
    try {
      expect(total).toBeGreaterThanOrEqual(17_000);
      const findings = editor.diagnostics().filter((f) => f.path === path);
      expect(findings).toHaveLength(1000);
      expect(findings.slice(0, 999).every((f) => !MORE.test(f.message))).toBe(true);
      expect(MORE.exec(findings[999]!.message)?.[1]).toBe(String(total - 1000));
      expect(editor.view().diagnostics.filter((f) => f.path === path)).toEqual(findings);
    } finally {
      editor.close();
    }
  }, 60_000);
  it('names unsaved buffers, never ia validate, in the note of findings left out while the editor holds one', () => {
    // A saved system whose 1,500 requires name `x`, which another saved file declares, so ia validate, reading the
    // saved files, reports none of them; an unsaved buffer of that other file leaves every one unmet in the editor.
    const root = workspace(null),
      path = '.ia/src/bad.ia',
      declares = '.ia/src/x.ia',
      added = '.ia/src/new.ia',
      text = missing('s0', 1500);
    put(root, path, text);
    put(root, declares, '#! ia 1.0\n@system x\n  provider "acme"\n  version "1.0.0"\n');
    const editor = new EditorWorkspace(root);
    try {
      expect(reported(root, path)).toBe(0);
      expect(editor.diagnostics()).toEqual([]);
      // `x` undeclared in a buffer of its file, then that file removed by a buffer of no text: the findings of the saved,
      // unchanged system are of the buffers, and the note of those left out says so, in its diagnostics and inspection.
      for (const overlay of [
        { path: declares, text: '#! ia 1.0\n', version: 1 },
        { path: declares, text: null, version: 2 },
      ]) {
        editor.update([overlay]);
        const findings = editor.diagnostics().filter((f) => f.path === path),
          view = editor.view(),
          record = view.records.find((summary) => summary.source.path === path)!,
          messages = editor.inspect(record.occurrence, view.stamp).checks.flatMap((entry) => entry.messages),
          label = `buffer of ${overlay.text === null ? 'no text' : 'text'}`;
        expect(findings, label).toHaveLength(1000);
        expect(findings.at(-1)!.message, label).toMatch(/ \(500 more, with unsaved buffers\)$/);
        expect(
          messages.flatMap((message) => UNSAVED.exec(message)?.[1] ?? []),
          label,
        ).toEqual(['500']);
        expect(
          [...findings.map((f) => f.message), ...messages].filter((message) => message.includes('ia validate')),
          label,
        ).toEqual([]);
      }
      // A buffer's own findings, of a file no saved file holds: ia validate reports none of them either.
      editor.update([{ path: added, text: missing('s1', 1500).replaceAll('- x', '- y'), version: 1 }]);
      const own = editor.diagnostics().filter((f) => f.path === added);
      expect(reported(root, added)).toBe(0);
      expect(own).toHaveLength(1000);
      expect(own.at(-1)!.message).toMatch(/ \(500 more, with unsaved buffers\)$/);
      // With no unsaved buffer, the one it holds being its file's saved text, the findings are the saved files', which
      // ia validate reports: here with `x` undeclared on disk.
      put(root, declares, '#! ia 1.0\n');
      editor.update([{ path, text, version: 1 }], true);
      const saved = editor.diagnostics().filter((f) => f.path === path);
      expect(saved).toHaveLength(1000);
      expect(MORE.exec(saved.at(-1)!.message)?.[1]).toBe(String(reported(root, path) - 1000));
    } finally {
      editor.close();
    }
  }, 60_000);
  it('reports at most 20,000 findings in all, every finding left out counted where one is shown', () => {
    const root = workspace(null);
    for (let index = 0; index < 21; index++)
      put(root, `.ia/src/f${String(index).padStart(2, '0')}.ia`, missing(`s${index}`, 1000));
    const total = reported(root),
      editor = new EditorWorkspace(root);
    try {
      expect(total).toBeGreaterThan(20_000);
      const findings = editor.diagnostics(),
        files = new Map<string, number>();
      for (const finding of findings) files.set(finding.path, (files.get(finding.path) ?? 0) + 1);
      expect(findings).toHaveLength(20_000);
      expect(Math.max(...files.values())).toBeLessThanOrEqual(1000);
      const noted = findings.reduce((sum, f) => sum + Number(MORE.exec(f.message)?.[1] ?? 0), 0);
      expect(findings.length + noted).toBe(total);
      expect(MORE.test(findings.at(-1)!.message)).toBe(true);
    } finally {
      editor.close();
    }
  }, 120_000);
  it('shows at most 1,000 new errors of a proposed file, the last naming how many more of the proposal, and refuses it for all of them', () => {
    const root = workspace(),
      editor = new EditorWorkspace(root),
      path = '.ia/src/systems/governance-system/records/many.ia',
      text = `#! ia 1.0\n${Array.from({ length: 1001 }, (_, index) => `@playbook p${index}\n  - x\n`).join('')}`;
    try {
      const result = editor.validateProposal([{ path, text }], editor.stamp()),
        count = /^(\d+) new admission error\(s\)\.$/.exec(result.messages.find((m) => m.endsWith('error(s).')) ?? '');
      // Admission counts every new error; the host is shown 1,000 of the file's, the last naming how many more of the
      // proposal. A proposal is never written, so no note sends the host to ia validate, which reads the saved files.
      expect(result.allowed).toBe(false);
      expect(Number(count?.[1])).toBeGreaterThanOrEqual(1001);
      const shown = result.diagnostics.filter((f) => f.path === path),
        noted = result.diagnostics.reduce((sum, f) => sum + Number(PROPOSED.exec(f.message)?.[1] ?? 0), 0);
      expect(shown).toHaveLength(1000);
      expect(shown.at(-1)!.message).toMatch(PROPOSED);
      expect(result.diagnostics.length + noted).toBe(Number(count?.[1]));
      expect(result.diagnostics.filter((f) => f.message.includes('ia validate'))).toEqual([]);
    } finally {
      editor.close();
    }
  }, 60_000);
  it('shows at most 1,000 messages of a check across its scopes when a record is inspected, the last naming how many more', () => {
    // One verdict of 1,500 findings (a system's requires naming no system), and 1,500 verdicts of one finding each
    // (laws without the field their schema requires, one verdict per law): a check's messages count across its scopes.
    const law = (index: number) => `@law many-${index}\n  meaning\n    says "x"\n  governance\n    severity blocking\n`;
    for (const [root, path] of [
      [workspace(null), '.ia/src/bad.ia', missing('s0', 1500)],
      [
        workspace(),
        '.ia/src/systems/governance-system/records/many.ia',
        `#! ia 1.0\n${Array.from({ length: 1500 }, (_, index) => law(index)).join('')}`,
      ],
    ].map(([root, path, text]) => {
      put(root!, path!, text!);
      return [root!, path!] as const;
    })) {
      const editor = new EditorWorkspace(root);
      try {
        const view = editor.view(),
          record = view.records.find((summary) => summary.source.path === path)!,
          checks = editor.inspect(record.occurrence, view.stamp).checks,
          db = open(root, { cache: false });
        try {
          // The verdicts an inspection of the record reads, and each check's findings in them, summed over its scopes.
          const inspected = db.report.verdicts.filter(
              (verdict) => verdict.scope === record.identity || verdict.findings.some((f) => f.path === path),
            ),
            totals = new Map<string, number>();
          for (const verdict of inspected)
            totals.set(verdict.check, (totals.get(verdict.check) ?? 0) + verdict.findings.length);
          expect(Math.max(...totals.values()), path).toBeGreaterThan(1000);
          // Each message shown stays with the verdict it came from, the first of its findings in order.
          expect(checks.map((entry) => entry.check)).toEqual(inspected.map((verdict) => verdict.check));
          checks.forEach((entry, index) =>
            expect(entry.messages.map((message) => message.replace(MORE, ''))).toEqual(
              inspected[index]!.findings.slice(0, entry.messages.length).map((finding) => finding.message),
            ),
          );
          for (const [check, total] of totals) {
            const shown = checks.filter((entry) => entry.check === check).flatMap((entry) => entry.messages);
            expect(shown, `${path} ${check}`).toHaveLength(Math.min(total, 1000));
            if (total > 1000) expect(MORE.exec(shown.at(-1)!)?.[1], `${path} ${check}`).toBe(String(total - 1000));
            expect(shown.every((message) => message.length <= 1024)).toBe(true);
          }
        } finally {
          db.close();
        }
      } finally {
        editor.close();
      }
    }
  }, 120_000);
  it('shortens a finding message past 1,024 characters and keeps shorter ones as they are', () => {
    const root = workspace(null),
      path = '.ia/src/long.ia';
    put(root, path, `#! ia 1.0\nx${'y'.repeat(2000)}\n@law z\n  - w\n`);
    const editor = new EditorWorkspace(root);
    try {
      const [long, short] = editor.diagnostics().filter((f) => f.path === path);
      expect(long!.message).toHaveLength(1024);
      expect(long!.message).toMatch(
        /^\.ia\/src\/long\.ia:2: expected a header '@<discriminator> <name>' at depth 0; found 'xy+\.\.\.$/,
      );
      expect(short).toEqual({
        code: 'IA-LANG-LIST-MALFORMED',
        message: '.ia/src/long.ia:4: an item needs a field or a section above it',
        severity: 'error',
        path,
        range: { start: { line: 3, character: 0 }, end: { line: 3, character: 5 } },
      } satisfies EditorFinding);
    } finally {
      editor.close();
    }
  });
  it('cuts a long message between characters, never inside a surrogate pair', () => {
    const root = workspace(null);
    // One of the two puts the cut where a pair would be split, whichever parity the message prefix has.
    for (const [name, token] of [
      ['a', 'x'],
      ['b', 'xx'],
    ])
      put(root, `.ia/src/${name}.ia`, `#! ia 1.0\n${token}${'\u{1F600}'.repeat(600)}\n`);
    const editor = new EditorWorkspace(root);
    try {
      const messages = editor.diagnostics().map((f) => f.message);
      expect(messages).toHaveLength(2);
      expect(messages.map((message) => message.length).sort()).toEqual([1023, 1024]);
      for (const message of messages) {
        expect(message.endsWith('...')).toBe(true);
        expect(message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      }
    } finally {
      editor.close();
    }
  });
  it('refuses sources past the analysis budget with its remedy, and opens once they are reduced', () => {
    const root = workspace(null),
      source = `#! ia 1.0\n#${'#'.repeat(1048576 - 12)}\n`;
    expect(Buffer.byteLength(source)).toBe(1048576);
    for (let index = 0; index < 17; index++) put(root, `.ia/src/m${String(index).padStart(2, '0')}.ia`, source);
    expect(thrown(() => new EditorWorkspace(root, { limits: ANALYSIS_LIMITS }))).toMatchObject({
      code: 'IA-DB-SOURCE-UNAVAILABLE',
      path: '.ia/src/m16.ia',
      message:
        'IA-DB-SOURCE-UNAVAILABLE: Sources exceed 16777216 bytes in all at .ia/src/m16.ia; reduce the sources, or run ia validate, which reads up to 67108864 bytes',
    });
    rmSync(resolve(root, '.ia/src/m16.ia'));
    const editor = new EditorWorkspace(root, { limits: ANALYSIS_LIMITS });
    try {
      expect(editor.sources.filter((s) => s.origin === 'local')).toHaveLength(16);
      // The budget stays the reader's: an update from disk is held to it too.
      put(root, '.ia/src/m16.ia', source);
      expect(thrown(() => editor.update([], true))).toMatchObject({ code: 'IA-DB-SOURCE-UNAVAILABLE' });
      expect(editor.sources.filter((s) => s.origin === 'local')).toHaveLength(16);
    } finally {
      editor.close();
    }
  }, 60_000);
  it('keeps its stamp, view and diagnostics when an update is stopped, and updates afterwards', () => {
    const root = workspace(),
      editor = new EditorWorkspace(root),
      text = '#! ia 1.0\n@playbook broken\n  - x\n';
    try {
      const stamp = editor.stamp(),
        view = editor.view(),
        diagnostics = editor.diagnostics();
      for (const refresh of [false, true]) {
        const stopped = AbortSignal.abort();
        expect(thrown(() => editor.update([{ path: methodPath, text, version: 2 }], refresh, stopped))).toBe(
          stopped.reason,
        );
        expect(editor.stamp()).toEqual(stamp);
        expect(editor.view()).toBe(view);
        expect(editor.diagnostics()).toEqual(diagnostics);
      }
      editor.update([{ path: methodPath, text, version: 2 }]);
      expect(editor.stamp().generation).toBe(stamp.generation + 1);
      expect(editor.diagnostics().some((f) => f.path === methodPath)).toBe(true);
    } finally {
      editor.close();
    }
    const stopped = AbortSignal.abort();
    expect(thrown(() => new EditorWorkspace(root, {}, stopped))).toBe(stopped.reason);
  });
  it('preserves trailing ... (N more) note when cutting an overlong finding message', () => {
    const root = workspace(null),
      path = '.ia/src/many-long.ia',
      lines = Array.from({ length: 40 }, (_, index) => (index === 31 ? `x${'y'.repeat(2000)}` : `line${index}`));
    put(root, path, `#! ia 1.0\n${lines.join('\n')}\n`);
    const editor = new EditorWorkspace(root);
    try {
      const findings = editor.diagnostics().filter((f) => f.path === path);
      expect(findings).toHaveLength(32);
      expect(findings[31]!.message.length).toBeLessThanOrEqual(1024);
      expect(findings[31]!.message).toMatch(/\.\.\. \.\.\. \(8 more\)$/);
    } finally {
      editor.close();
    }
  });
  it('shows hover findings for records past a file’s 1,000th finding', () => {
    const root = workspace(),
      path = '.ia/src/systems/governance-system/records/many-laws.ia',
      law = (index: number) => `@law hover-${index}\n  meaning\n    says "x"\n  governance\n    severity blocking\n`;
    put(root, path, `#! ia 1.0\n${Array.from({ length: 1500 }, (_, index) => law(index)).join('')}`);
    const editor = new EditorWorkspace(root);
    try {
      expect(editor.diagnostics().filter((f) => f.path === path)).toHaveLength(1000);
      // Law 1400's meaning section starts at line 3 + 1400 * 5 = 7003 (0-based 7002).
      const hovered = editor.hover(path, { line: 7002, character: 2 });
      expect(hovered?.markdown).toContain('hover-1400');
      expect(hovered?.markdown).toContain('IA-COMP-FIELD-MISSING');
    } finally {
      editor.close();
    }
  }, 60_000);
  it('returns candidate-sized failure messages in validateProposal instead of throwing buffer wording', () => {
    const root = workspace(),
      total = new EditorWorkspace(root).sources.reduce((n, s) => n + Buffer.byteLength(s.text), 0),
      file = {
        path: '.ia/src/systems/governance-system/records/fresh-method.ia',
        text: playbook('fresh-method'),
      },
      editor = new EditorWorkspace(root, { limits: { totalBytes: total + 10 } });
    try {
      const result = editor.validateProposal([file], editor.stamp());
      expect(result.allowed).toBe(false);
      expect(result.messages).toEqual([expect.stringContaining('Candidate sources exceed')]);
      expect(result.messages.join(' ')).not.toContain('buffers');
    } finally {
      editor.close();
    }
  });
});
