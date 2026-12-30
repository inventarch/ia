import { afterEach, expect, it, vi } from 'vitest';
import { readWorkspaceBytes } from '@inventarch/db';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Foundation } from '../src/foundation.js';
import { digest } from '../src/format.js';
import { captureKnowledge, sharedNativeReader } from '../src/local.js';
import { openKnowledgeView } from '../src/view.js';
vi.mock('@inventarch/db', { spy: true });
const base = JSON.parse(
  readFileSync(new URL('./fixtures/legacy-foundation.json', import.meta.url), 'utf8'),
) as Foundation;
const sources = base.capture.sources
  .filter((s) => s.location.placement.kind === 'adopted')
  .map((s) => ({ path: s.path.replace(/^\.ia\/distributions\/store\/[^/]+\//, ''), text: s.text }));
const input = { adopted: [{ id: 'public-base', revision: digest(sources), sources }] };
const ID = 'work-system/contract/spec/alpha';
it.each(['authored', 'adopted'])(
  'scoped closure cannot distinguish an excluded %s target from an absent target',
  (placement) => {
    const observations = [];
    for (const present of [false, true]) {
      const root = local(),
        path = join(root, '.ia/src/note.ia');
      writeFileSync(path, readFileSync(path, 'utf8') + '  relationships\n    cites @spec hidden\n');
      const hidden =
        '#! ia 1.0\n@spec hidden\n  meaning\n    says "Hidden."\n  work\n    title "Hidden"\n    status draft\n';
      const hiddenSources = [{ path: '.ia/src/hidden.ia', text: hidden }];
      const scopedInput = {
        adopted: [
          ...input.adopted,
          ...(present && placement === 'adopted'
            ? [{ id: 'private-notes', revision: digest(hiddenSources), sources: hiddenSources }]
            : []),
        ],
      };
      if (present && placement === 'authored')
        writeFileSync(
          join(root, '.ia/src/hidden.ia'),
          '#! ia 1.0\n@spec hidden\n  meaning\n    says "Hidden."\n  work\n    title "Hidden"\n    status draft\n',
        );
      const view = openKnowledgeView(captureKnowledge(root, { input: scopedInput, identities: [ID] }));
      try {
        const { snapshot: _snapshot, ...check } = view.check();
        observations.push({ check, incomplete: view.search('needle').incomplete, edges: view.traverse(ID).edges });
      } finally {
        view.close();
      }
    }
    expect(observations[0]).toEqual(observations[1]);
  },
);

it('reports missing identity and fragment targets without disclosing excluded records', () => {
  for (const target of ['@spec missing', '@spec alpha#missing']) {
    const root = local(),
      path = join(root, '.ia/src/note.ia');
    writeFileSync(path, readFileSync(path, 'utf8') + '  relationships\n    cites ' + target + '\n');
    const view = openKnowledgeView(captureKnowledge(root, { input, identities: [ID] }));
    try {
      expect(view.check().ok).toBe(false);
      expect(view.search('needle').incomplete).toBe(true);
      expect(JSON.stringify(view.check())).not.toContain('missing');
    } finally {
      view.close();
    }
  }
});

it.each(['cites', 'cited-by'])('preserves cross-file graph direction for %s', (spelling) => {
  const root = local(),
    path = join(root, '.ia/src/note.ia');
  writeFileSync(path, readFileSync(path, 'utf8') + '  relationships\n    ' + spelling + ' @spec beta\n');
  writeFileSync(
    join(root, '.ia/src/beta.ia'),
    '#! ia 1.0\n@spec beta\n  meaning\n    says "Beta."\n  work\n    title "Beta"\n    status draft\n',
  );
  const snapshot = captureKnowledge(root, { input }),
    beta = 'work-system/contract/spec/beta';
  expect(snapshot.edges).toEqual([
    expect.objectContaining({
      from: spelling === 'cites' ? ID : beta,
      predicate: 'cite',
      to: spelling === 'cites' ? beta : ID,
    }),
  ]);
});

const roots: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function local() {
  const root = mkdtempSync(join(tmpdir(), 'ia knowledge local '));
  roots.push(root);
  mkdirSync(join(root, '.ia/src'), { recursive: true });
  writeFileSync(
    join(root, '.ia/src/note.ia'),
    '#! ia 1.0\n@spec alpha\n  meaning\n    says "Alpha."\n  work\n    title "Alpha"\n    status draft\n    source "README.md"\n',
  );
  writeFileSync(join(root, 'README.md'), '# Alpha\n\n' + 'padding '.repeat(80) + 'document-only needle.\n');
  return root;
}
it('captures a workspace through a root reached by a link', () => {
  const root = local(),
    parent = mkdtempSync(join(tmpdir(), 'ia knowledge link ')),
    link = join(parent, 'root');
  roots.push(parent);
  symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  expect(captureKnowledge(link, { input }).records.map((r) => r.identity)).toEqual([ID]);
});
it('finds bound document-only text with a match-centered excerpt and creates no .kb folder', () => {
  const root = local(),
    view = openKnowledgeView(captureKnowledge(root, { input }));
  try {
    expect(view.search('document-only')).toMatchObject({
      results: [{ identity: ID, excerpt: expect.stringContaining('document-only') }],
      truncated: false,
    });
    expect(view.read(ID)).toMatchObject({
      body: expect.stringContaining('document-only'),
      citation: { kind: 'working-tree' },
    });
    expect(existsSync(join(root, '.kb'))).toBe(false);
  } finally {
    view.close();
  }
});
it('does not resolve an old local citation against changed document bytes', () => {
  const root = local(),
    first = openKnowledgeView(captureKnowledge(root, { input }));
  const citation = first.read(ID).citation;
  writeFileSync(join(root, 'README.md'), '# Alpha\n\nDifferent content.\n');
  const second = openKnowledgeView(captureKnowledge(root, { input }));
  try {
    expect(() => second.resolveCitation(citation)).toThrow(/snapshot unavailable/);
    expect(first.resolveCitation(citation).body).toContain('document-only');
  } finally {
    first.close();
    second.close();
  }
});
it('scope excludes hidden body terms, identities and edges without reading the hidden resource', () => {
  const root = local();
  writeFileSync(
    join(root, '.ia/src/hidden.ia'),
    '#! ia 1.0\n@spec hidden\n  meaning\n    says "Hidden."\n  work\n    title "Hidden"\n    status draft\n    source "hidden.md"\n  relationships\n    cites @spec alpha\n',
  );
  writeFileSync(join(root, 'hidden.md'), 'private-body-term');
  vi.mocked(readWorkspaceBytes).mockClear();
  const view = openKnowledgeView(captureKnowledge(root, { input, identities: [ID] }));
  try {
    expect(readWorkspaceBytes).toHaveBeenCalledWith(root, 'README.md', expect.any(Number));
    expect(vi.mocked(readWorkspaceBytes).mock.calls.some(([, path]) => path === 'hidden.md')).toBe(false);
    expect(view.search('private-body-term')).toMatchObject({ results: [], truncated: false, incomplete: false });
    expect(view.check()).toMatchObject({ records: 1, unavailable: [] });
    expect(view.traverse(ID)).toMatchObject({ identities: [ID], edges: [] });
    expect(() => view.read('work-system/contract/spec/hidden')).toThrow('Knowledge not available in this scope');
  } finally {
    view.close();
  }
});
it('refuses stale graph scopes, oversized responses and closed views', () => {
  const root = local();
  expect(() => captureKnowledge(root, { input, expectedRevision: '0'.repeat(64) })).toThrow('revision changed');
  writeFileSync(join(root, 'README.md'), 'a'.repeat(50 * 1024));
  const view = openKnowledgeView(captureKnowledge(root, { input }));
  expect(() => view.read(ID)).toThrow(/48 KiB/);
  expect(() => view.search('a', 101)).toThrow();
  view.close();
  expect(() => view.search('a')).toThrow(/closed/);
});
it('reports unsupported external body locators unavailable without fetching them', () => {
  const root = local(),
    path = join(root, '.ia/src/note.ia');
  writeFileSync(path, readFileSync(path, 'utf8').replace('README.md', 'https://example.invalid/private.md'));
  const view = openKnowledgeView(captureKnowledge(root, { input }));
  try {
    expect(view.check()).toMatchObject({ ok: false, records: 0, unavailable: [{ identity: ID }] });
    expect(view.search('example')).toMatchObject({ results: [], incomplete: true });
  } finally {
    view.close();
  }
});
it('keeps an open knowledge view able to read record fragments after a changed workspace snapshot is captured', () => {
  const root = local(),
    pbPath = join(root, '.ia/src/playbook.ia'),
    pbId = 'governance-system/definition/procedure/demo-pb';
  writeFileSync(
    pbPath,
    [
      '#! ia 1.0',
      '@playbook demo-pb',
      '  meaning',
      '    says "Demo playbook v1."',
      '    answers "How does demo run?"',
      '  cognition',
      '    orient',
      '      primary Memory',
      '      Memory means "First orient cell v1."',
      '    plan',
      '      primary Inference',
      '      Inference means "First plan cell v1."',
      '',
    ].join('\n'),
  );
  const first = openKnowledgeView(captureKnowledge(root, { input }));
  writeFileSync(
    pbPath,
    readFileSync(pbPath, 'utf8')
      .replace('First orient cell v1.', 'Updated orient cell v2.')
      .replace('First plan cell v1.', 'Updated plan cell v2.'),
  );
  let second: ReturnType<typeof openKnowledgeView> | undefined;
  try {
    expect(first.read(`${pbId}#orient/Memory`).body).toContain('First orient cell v1.');
    second = openKnowledgeView(captureKnowledge(root, { input }));
    expect(second.read(`${pbId}#orient/Memory`).body).toContain('Updated orient cell v2.');
    // Subsequent fragment read on the earlier view still succeeds on its pinned snapshot without IA-DB-SCOPE-UNAVAILABLE.
    expect(first.read(`${pbId}#plan/Inference`).body).toContain('First plan cell v1.');
  } finally {
    first.close();
    second?.close();
  }
});

it('retries a fragment read with a fresh scope when the shared native reader evicts the cached scope token (IA-DB-STALE)', () => {
  const root = local(),
    pbPath = join(root, '.ia/src/playbook.ia'),
    pbId = 'governance-system/definition/procedure/demo-pb';
  writeFileSync(
    pbPath,
    [
      '#! ia 1.0',
      '@playbook demo-pb',
      '  meaning',
      '    says "Demo playbook."',
      '    answers "How does demo run?"',
      '  cognition',
      '    orient',
      '      primary Memory',
      '      Memory means "Orient cell content."',
      '    plan',
      '      primary Inference',
      '      Inference means "Plan cell content."',
      '    act',
      '      primary Decision',
      '      Decision means "Act cell content."',
      '',
    ].join('\n'),
  );
  const snapshot = captureKnowledge(root, { input }),
    view = openKnowledgeView(snapshot);
  try {
    expect(view.read(`${pbId}#orient/Memory`).body).toContain('Orient cell content.');
    const shared = sharedNativeReader(snapshot.capture),
      newerThanHeld = shared.resolveScope().token;
    for (let i = 0; i < 4096; i++) shared.resolveScope();
    expect(() => shared.get(pbId, { within: newerThanHeld })).toThrow(expect.objectContaining({ code: 'IA-DB-STALE' }));
    expect(view.read(`${pbId}#plan/Inference`).body).toContain('Plan cell content.');
    expect(view.read(`${pbId}#act/Decision`).body).toContain('Act cell content.');
  } finally {
    view.close();
  }
});

it('marks work-word maturity and self-ratification across read, search and resolveCitation without altering citations or non-work records', () => {
  const root = local();
  writeFileSync(
    join(root, '.ia/src/standing.ia'),
    [
      '#! ia 1.0',
      '',
      '@spec accepted-spec',
      '  meaning',
      '    says "Standing token accepted specification."',
      '  work',
      '    title "Accepted spec"',
      '    status accepted',
      '',
      '@decision self-dec',
      '  meaning',
      '    says "Standing token self-ratified decision."',
      '  work',
      '    title "Self decision"',
      '    status made',
      '    owner "Alice"',
      '  decision',
      '    question "Proceed?"',
      '    decider "alice"',
      '    choice "yes"',
      '',
      '@agent neutral-agent',
      '  meaning',
      '    says "Standing token non-work agent."',
      '    answers "Who is neutral-agent?"',
      '  governance',
      '    applies []',
      '',
    ].join('\n'),
  );
  const view = openKnowledgeView(captureKnowledge(root, { input }));
  try {
    const draft = view.read(ID);
    const accepted = view.read('work-system/contract/spec/accepted-spec');
    const selfDec = view.read('work-system/definition/decision/self-dec');
    const nonWork = view.read('agent-system/binding/agent/neutral-agent');
    expect(draft.maturity).toBe('provisional');
    expect(accepted.maturity).toBe('ratified');
    expect(selfDec).toMatchObject({ maturity: 'ratified', selfRatified: true });
    expect(Object.hasOwn(nonWork, 'maturity')).toBe(false);
    expect(Object.hasOwn(accepted.citation, 'maturity')).toBe(false);
    expect(view.resolveCitation(selfDec.citation)).toMatchObject({
      identity: 'work-system/definition/decision/self-dec',
      maturity: 'ratified',
      selfRatified: true,
    });
    const searched = view.search('Standing token');
    const byId = new Map(searched.results.map((item) => [item.identity, item]));
    expect(byId.get('work-system/contract/spec/accepted-spec')?.maturity).toBe('ratified');
    expect(byId.get('work-system/definition/decision/self-dec')).toMatchObject({
      maturity: 'ratified',
      selfRatified: true,
    });
    expect(Object.hasOwn(byId.get('agent-system/binding/agent/neutral-agent')!, 'maturity')).toBe(false);
    // Traverse exposes maturity for traversed work records while preserving identities and edges.
    const traversed = view.traverse('work-system/definition/decision/self-dec');
    expect(traversed.identities).toContain('work-system/definition/decision/self-dec');
    expect(traversed.maturity?.['work-system/definition/decision/self-dec']).toEqual({
      maturity: 'ratified',
      selfRatified: true,
    });
  } finally {
    view.close();
  }
});

it('preserves legacy snapshot and citation digests without hashing maturity, and agrees with ia read on satisfied milestones and installed owner-agents', () => {
  const root = local();
  writeFileSync(
    join(root, '.ia/src/delivery.ia'),
    [
      '#! ia 1.0',
      '',
      '@plan p',
      '  meaning',
      '    says "Closed delivery plan."',
      '  work',
      '    title "P"',
      '    status closed',
      '',
      '@milestone m',
      '  meaning',
      '    says "Closed delivery milestone."',
      '  work',
      '    title "M"',
      '    status closed',
      '    plan @plan p',
      '    exit "Done."',
      '',
      '@task t',
      '  meaning',
      '    says "Closed delivery task owned by installed steward agent."',
      '  work',
      '    title "T"',
      '    status closed',
      '    milestone @milestone m',
      '    owner "alice"',
      '    owner-agent @agent public-work-system-steward',
      '',
    ].join('\n'),
  );
  // First capture to obtain t's exact content digest, then attach an independent observation.
  const firstSnap = captureKnowledge(root, { input });
  const tDigest = sharedNativeReader(firstSnap.capture).get('work-system/definition/task/t')!.digest;
  writeFileSync(
    join(root, '.ia/src/obs.ia'),
    [
      '#! ia 1.0',
      '',
      '@observation t-checked',
      '  meaning',
      '    says "Independent verification of delivery task t."',
      '    answers "Did t pass?"',
      '  evidence',
      '    origin check',
      '    actor "reviewer"',
      '    observed-at "2026-10-08T00:00:00Z"',
      '    captured-at "2026-10-08T00:00:00Z"',
      '    workspace "kb"',
      '    locator "work-system/definition/task/t"',
      `    revision "${tDigest}"`,
      '    bundle ".ia/learning/observations/t-checked.json"',
      `    digest "${'0'.repeat(64)}"`,
      '    availability unavailable',
      '    subject @task t',
      `    subject-revision "${tDigest}"`,
      '    evaluator "ia-compliance@1.1.0"',
      '    move Verification',
      '    verdict success',
      '  interpretation',
      '    applies "Current revision."',
      '    limits "Fixture."',
      '    reason "Independent exit evidence."',
      '    basis inference',
      '  retention',
      '    status retained',
      '',
    ].join('\n'),
  );
  const snap = captureKnowledge(root, { input });
  // Verify snapshot digest matches the exact legacy digest computed WITHOUT maturity/selfRatified on records.
  const legacyDigest = digest({
    format: snap.format,
    ...(snap.formatVersion === undefined ? {} : { formatVersion: snap.formatVersion }),
    sourceId: snap.sourceId,
    nativeGraphRevision: snap.nativeGraphRevision,
    records: snap.records.map(({ body: _b, maturity: _m, selfRatified: _s, ...rest }) => rest),
    edges: snap.edges,
    unavailable: snap.unavailable,
  });
  expect(snap.digest).toBe(legacyDigest);

  // Verify unnarrowed KB read agrees with ia read / ia next on closed task (with installed owner-agent), milestone and plan,
  // and that a legacy citation pinned to legacyDigest resolves cleanly.
  const view = openKnowledgeView(snap);
  try {
    const readT = view.read('work-system/definition/task/t');
    const readM = view.read('work-system/definition/milestone/m');
    const readP = view.read('work-system/definition/plan/p');
    expect(readT.maturity).toBe('ratified');
    expect(readM.maturity).toBe('ratified');
    expect(readP.maturity).toBe('ratified');
    const legacyCitation = {
      format: 'ia.kb.citation.v1',
      kind: 'working-tree',
      sourceId: snap.sourceId,
      snapshot: legacyDigest,
      locator: 'work-system/definition/milestone/m',
      identity: 'work-system/definition/milestone/m',
      body: readM.bodySha256,
    };
    expect(view.resolveCitation(legacyCitation)).toMatchObject({
      identity: 'work-system/definition/milestone/m',
      maturity: 'ratified',
    });
    expect(view.traverse('work-system/definition/task/t').maturity?.['work-system/definition/task/t']).toEqual({
      maturity: 'ratified',
    });
  } finally {
    view.close();
  }
});
