import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KERNEL_DIGEST,
  LANGUAGE_VERSION,
  PURPOSE_UNSET_PLACEHOLDER,
  WORK_KIND_LOCAL_ID,
  buildRegistry,
  compile,
  isPurposePlaceholder,
  isWorkKindLocalId,
  parse,
} from '@inventarch/language';
import type { Location } from '@inventarch/language';
import { load } from '@inventarch/graph';
import {
  CHECK_IDS,
  COMP_CODES,
  WORK_KIND_CHECK,
  WORK_KIND_CODE,
  WORKSPACE_PURPOSE_CHECK,
  WORKSPACE_PURPOSE_CODE,
  canEnforceBlockingLaw,
  evaluate,
  validateWorkKinds,
  workspacePurposeAssessments,
} from '../src/index.js';
import * as legacyNative from './native.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
function walkIa(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'dist', '.git'].includes(entry.name)) return [];
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) return walkIa(full);
    return entry.name.endsWith('.ia') ? [full] : [];
  });
}

// Load the live floor + system definitions (which carry WIR-2's upgraded workspace.schema.ia and work-kind.schema.ia).
const liveBaseInputs = [...walkIa(resolve(repoRoot, '.ia/src/floor')), ...walkIa(resolve(repoRoot, '.ia/src/systems'))]
  .sort()
  .map((full) => {
    const rel = '.ia/src/' + relative(resolve(repoRoot, '.ia/src'), full).replaceAll('\\', '/');
    const location: Location = rel.startsWith('.ia/src/floor/')
      ? { placement: { kind: 'floor', band: 10, reach: '' }, provenance: 'bootstrap' }
      : { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' };
    return { path: rel, text: readFileSync(full, 'utf8'), location };
  });
const liveBaseSources = liveBaseInputs.map((i) => ({ ...parse(i.text, i.path), location: i.location }));
const liveRegistered = buildRegistry(liveBaseSources);
if (liveRegistered.diagnostics.length > 0) throw new Error(JSON.stringify(liveRegistered.diagnostics));
const liveRegistry = liveRegistered.registry;
const livePass1 = liveBaseSources.flatMap((s) => compile(s.ast, liveRegistry, s.location, []).records);
const liveBaseRecords = liveBaseSources.flatMap((s) => {
  const result = compile(
    s.ast,
    liveRegistry,
    s.location,
    livePass1.filter((r) => r.source.path !== s.ast.path),
  );
  if (result.diagnostics.length > 0) throw new Error(JSON.stringify(result.diagnostics));
  return result.records;
});

const AUTHORED: Location = { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' };
const ADOPTED: Location = { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'workspace' };

type SourceSpec = readonly [path: string, text: string, loc?: Location];
function graphOf(...entries: readonly SourceSpec[]) {
  const added = entries.map(([p, text, loc]) => ({ path: p, text: `#! ia 1.0\n${text}`, location: loc ?? AUTHORED }));
  const pass = (pool: typeof liveBaseRecords) =>
    added.flatMap(
      (s) =>
        compile(
          parse(s.text, s.path).ast,
          liveRegistry,
          s.location,
          pool.filter((r) => r.source.path !== s.path),
        ).records,
    );
  const compiled = pass([...liveBaseRecords, ...pass(liveBaseRecords)]);
  return load([...liveBaseRecords, ...compiled], liveRegistry, {
    sources: [...liveBaseInputs, ...added],
    languageVersion: LANGUAGE_VERSION,
    kernelDigest: KERNEL_DIGEST,
    location: '',
  });
}

const VALID_WS = `
@workspace demo-ws
  meaning
    says "Demo workspace for testing purpose and work-kinds."
    answers "What does demo-ws own?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src @authored"]
  purpose
    says "Maintain demo specifications and schema definitions."
    select-when "A demo specification or schema changes."
    avoid-when "Only unrelated UI styling changes."
`;

const VALID_KIND_WORDS = `
@work-kind demo-ws-author-spec
  meaning
    says "Turn a demo requirement into a reviewed specification."
    answers "Which spec enters the demo register?"
  owner
    workspace @workspace demo-ws
    local-id author-spec
  knowledge
    reads [spec, schema]
    read-sources [".ia/src @authored"]
    keeps [task]
    keep-sources [".ia/src @authored"]
  delivery
    words [spec, system]
    destination "demo specification register"
    acceptance "Spec passes validation and links to an active task."
`;

const VALID_KIND_ARTIFACT = `
@work-kind demo-ws-build-bundle
  meaning
    says "Package the demo artifacts into a verified projection bundle."
    answers "Which bundle ships?"
  owner
    workspace @workspace demo-ws
    local-id build-bundle
  knowledge
    reads []
    keeps []
  delivery
    artifact-type "demo-bundle"
    artifact-set @artifact-set projection
    destination "demo release bundle"
    acceptance "Bundle tests pass."
`;

describe('shared #152 constants and check-id registration', () => {
  it('registers COMP-WORK-KIND as blocking and WORKSPACE-PURPOSE as warning-only', () => {
    expect(PURPOSE_UNSET_PLACEHOLDER).toBe('__IA_PURPOSE_UNSET__');
    expect(isPurposePlaceholder('__IA_PURPOSE_UNSET__')).toBe(true);
    expect(isPurposePlaceholder('  __IA_PURPOSE_UNSET__  ')).toBe(true);
    expect(isPurposePlaceholder('Replace the __IA_PURPOSE_UNSET__ placeholder with real prose.')).toBe(false);
    expect(WORK_KIND_LOCAL_ID.test('review-change')).toBe(true);
    expect(isWorkKindLocalId('extend-vocabulary-2')).toBe(true);
    expect(isWorkKindLocalId('Review-Change')).toBe(false);
    expect(isWorkKindLocalId('bad--hyphen')).toBe(false);
    expect(isWorkKindLocalId('trailing-')).toBe(false);
    expect(isWorkKindLocalId('has_underscore')).toBe(false);
    expect(isWorkKindLocalId('has#hash')).toBe(false);

    expect(CHECK_IDS).toContain(WORK_KIND_CHECK);
    expect(CHECK_IDS).toContain(WORKSPACE_PURPOSE_CHECK);
    expect(COMP_CODES).toContain(WORK_KIND_CODE);
    expect(COMP_CODES).toContain(WORKSPACE_PURPOSE_CODE);
    expect(canEnforceBlockingLaw(WORK_KIND_CHECK)).toBe(true);
    expect(canEnforceBlockingLaw(WORKSPACE_PURPOSE_CHECK)).toBe(false);
  });
});

describe('valid workspace purpose and @work-kind declarations', () => {
  it('admits record delivery, artifact delivery, empty [] lists, Decision A floor {schema, system}, and shared local-id across distinct workspaces', () => {
    const secondWs = `
@workspace peer-ws
  meaning
    says "Peer workspace."
    answers "What does peer-ws own?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/peer @authored"]
  purpose
    says "Maintain peer workspace artifacts."
`;
    const sharedLocalA = `
@work-kind demo-ws-review-change
  meaning
    says "Assess demo change."
    answers "Which findings?"
  owner
    workspace @workspace demo-ws
    local-id review-change
  knowledge
    reads [decision]
    keeps [task]
  delivery
    words [decision]
    destination "demo review"
    acceptance "Cites decision."
`;
    const sharedLocalB = `
@work-kind peer-ws-review-change
  meaning
    says "Assess peer change."
    answers "Which findings?"
  owner
    workspace @workspace peer-ws
    local-id review-change
  knowledge
    reads [decision]
    keeps [task]
  delivery
    words [decision]
    destination "peer review"
    acceptance "Cites decision."
`;
    const graph = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/work-kinds.ia', `${VALID_KIND_WORDS}\n${VALID_KIND_ARTIFACT}\n${sharedLocalA}`],
      ['.ia/src/peer/workspace.ia', secondWs],
      ['.ia/src/peer/work-kinds.ia', sharedLocalB],
    );
    expect(validateWorkKinds(graph)).toEqual([]);
    expect(workspacePurposeAssessments(graph)).toEqual([]);
  });
});

describe('WORKSPACE-PURPOSE advisory warnings (IA-COMP-WORKSPACE-PURPOSE)', () => {
  it('warns on missing purpose under upgraded schema, but emits nothing under legacy schema without purpose', () => {
    const noPurpose = `
@workspace legacy-ws
  meaning
    says "Legacy workspace."
    answers "What does it hold?"
  composition
    systems [@system workspace-system]
    sources [".ia/src @authored"]
`;
    const graph = graphOf(['.ia/src/workspace.ia', noPurpose]);
    const findings = workspacePurposeAssessments(graph).flatMap((a) => a.findings);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ code: WORKSPACE_PURPOSE_CODE, severity: 'warning' });
    expect(findings[0]!.message).toContain('purpose-missing');

    // Legacy schema (pre-WIR-2 native corpus) without purpose section on @schema workspace stays silent.
    const legacyAdded = { path: '.ia/src/workspace.ia', text: `#! ia 1.0\n${noPurpose}`, location: AUTHORED };
    const legacyCompiled = compile(
      parse(legacyAdded.text, legacyAdded.path).ast,
      legacyNative.registry,
      AUTHORED,
      legacyNative.records,
    ).records;
    const legacyGraph = load([...legacyNative.records, ...legacyCompiled], legacyNative.registry, {
      sources: [...legacyNative.inputs, legacyAdded],
      languageVersion: LANGUAGE_VERSION,
      kernelDigest: KERNEL_DIGEST,
      location: '',
    });
    expect(workspacePurposeAssessments(legacyGraph)).toEqual([]);
  });

  it('warns on reserved placeholder __IA_PURPOSE_UNSET__ but accepts human prose mentioning placeholders', () => {
    const placeholderWs = VALID_WS.replace(
      'says "Maintain demo specifications and schema definitions."',
      `says "${PURPOSE_UNSET_PLACEHOLDER}"`,
    );
    const gPlaceholder = graphOf(['.ia/src/workspace.ia', placeholderWs]);
    const fPlaceholder = workspacePurposeAssessments(gPlaceholder).flatMap((a) => a.findings);
    expect(fPlaceholder).toHaveLength(1);
    expect(fPlaceholder[0]).toMatchObject({ code: WORKSPACE_PURPOSE_CODE, severity: 'warning' });
    expect(fPlaceholder[0]!.message).toContain('purpose-placeholder');

    const humanProseWs = VALID_WS.replace(
      'says "Maintain demo specifications and schema definitions."',
      'says "Replace the __IA_PURPOSE_UNSET__ placeholder convention across workspace templates."',
    );
    const gHuman = graphOf(['.ia/src/workspace.ia', humanProseWs], ['.ia/src/work-kinds.ia', VALID_KIND_WORDS]);
    expect(workspacePurposeAssessments(gHuman)).toEqual([]);
  });

  it('warns work-kinds-missing when genuine purpose has 0 kinds, and suppresses it when an unadmitted work-kind exists', () => {
    const graph = graphOf(['.ia/src/workspace.ia', VALID_WS]);
    const fMissing = workspacePurposeAssessments(graph).flatMap((a) => a.findings);
    expect(fMissing).toHaveLength(1);
    expect(fMissing[0]!.message).toContain('work-kinds-missing');

    // Suppress when db passes an unadmitted @work-kind in the workspace's authored root.
    const suppressed = workspacePurposeAssessments(graph, {
      unadmitted: [{ word: 'work-kind', path: '.ia/src/work-kinds.ia', band: 100 }],
    });
    expect(suppressed).toEqual([]);
  });

  it('warns kinds-without-purpose when valid work-kinds exist on a workspace lacking purpose', () => {
    const noPurpose = VALID_WS.split('  purpose\n')[0]!;
    const graph = graphOf(['.ia/src/workspace.ia', noPurpose], ['.ia/src/work-kinds.ia', VALID_KIND_WORDS]);
    expect(validateWorkKinds(graph)).toEqual([]);
    const findings = workspacePurposeAssessments(graph).flatMap((a) => a.findings);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain('kinds-without-purpose');
  });
});

describe('COMP-WORK-KIND blocking refusals (IA-COMP-WORK-KIND)', () => {
  const errorsOf = (graph: ReturnType<typeof graphOf>) =>
    validateWorkKinds(graph)
      .flatMap((a) => a.findings)
      .filter((f) => f.severity === 'error');

  it('1. refuses duplicate purpose sections on @workspace (both adjacent and split blocks)', () => {
    const splitDup = `${VALID_WS}
  purpose
    says "Second split purpose block."
`;
    const g = graphOf(['.ia/src/workspace.ia', splitDup]);
    const errs = errorsOf(g);
    expect(errs.some((e) => e.code === WORK_KIND_CODE && e.message.includes('duplicate-purpose'))).toBe(true);
  });

  it('2. refuses blank text fields on @workspace purpose and @work-kind meaning/delivery', () => {
    const blankPurpose = VALID_WS.replace(
      'says "Maintain demo specifications and schema definitions."',
      'says "   "',
    ).replace('select-when "A demo specification or schema changes."', 'select-when ""');
    const blankKind = VALID_KIND_ARTIFACT.replace('artifact-type "demo-bundle"', 'artifact-type "  "').replace(
      'destination "demo release bundle"',
      'destination ""',
    );
    const g = graphOf(['.ia/src/workspace.ia', blankPurpose], ['.ia/src/work-kinds.ia', blankKind]);
    const blanks = errorsOf(g).filter((e) => e.message.includes('blank-field'));
    expect(blanks.length).toBeGreaterThanOrEqual(4);
  });

  it('3. refuses invalid owner.local-id slugs', () => {
    const badSlug = VALID_KIND_WORDS.replace('local-id author-spec', 'local-id Bad--Slug');
    const g = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/work-kinds.ia', badSlug]);
    expect(errorsOf(g).some((e) => e.message.includes('invalid-local-id'))).toBe(true);
  });

  it('4 & 5. refuses orphan owner.workspace and foreign-owner-closure (band 90 kit or another workspace root)', () => {
    const orphan = VALID_KIND_WORDS.replace('workspace @workspace demo-ws', 'workspace @workspace nonexistent-ws');
    const gOrphan = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/work-kinds.ia', orphan]);
    expect(errorsOf(gOrphan).some((e) => e.message.includes('orphan-owner'))).toBe(true);

    // Band-90 adopted/kit work-kind trying to claim local ownership of band-100 demo-ws.
    const gAdopted = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/kit-wk.ia', VALID_KIND_WORDS, ADOPTED]);
    expect(errorsOf(gAdopted).some((e) => e.message.includes('foreign-owner-closure'))).toBe(true);

    // Band-100 work-kind sitting in peer-ws's authored root claiming demo-ws.
    const peerWs = `
@workspace peer-ws
  meaning
    says "Peer."
    answers "Peer?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/peer @authored"]
  purpose
    says "Own peer work."
`;
    const gForeign = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/peer/workspace.ia', peerWs],
      ['.ia/src/peer/stolen.ia', VALID_KIND_WORDS],
    );
    expect(errorsOf(gForeign).some((e) => e.message.includes('foreign-owner-closure'))).toBe(true);
  });

  it('6. refuses BOTH colliding siblings on duplicate (owner.workspace, owner.local-id)', () => {
    const dupB = VALID_KIND_WORDS.replace('@work-kind demo-ws-author-spec', '@work-kind demo-ws-author-spec-copy');
    const g = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/work-kinds.ia', `${VALID_KIND_WORDS}\n${dupB}`]);
    const dupErrs = errorsOf(g).filter((e) => e.message.includes('duplicate-local-id'));
    expect(dupErrs.map((e) => e.identity).sort()).toEqual([
      'workspace-system/definition/work-kind/demo-ws-author-spec',
      'workspace-system/definition/work-kind/demo-ws-author-spec-copy',
    ]);
  });

  it('7. refuses missing explicit reads or keeps declaration in knowledge', () => {
    const missingReads = `
@work-kind demo-ws-no-reads
  meaning
    says "Work."
    answers "Result?"
  owner
    workspace @workspace demo-ws
    local-id no-reads
  knowledge
    keeps [task]
  delivery
    words [spec]
    destination "dest"
    acceptance "ok"
`;
    const missingKeeps = `
@work-kind demo-ws-no-keeps
  meaning
    says "Work."
    answers "Result?"
  owner
    workspace @workspace demo-ws
    local-id no-keeps
  knowledge
    reads [spec]
  delivery
    words [spec]
    destination "dest"
    acceptance "ok"
`;
    const g = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/wk.ia', `${missingReads}\n${missingKeeps}`]);
    const errs = errorsOf(g);
    expect(errs.some((e) => e.message.includes('missing-knowledge-reads'))).toBe(true);
    expect(errs.some((e) => e.message.includes('missing-knowledge-keeps'))).toBe(true);
  });

  it('8. enforces Decision A AllowedWords(W, G): admits composed + floor {schema, system}, refuses uncomposed, any-adopter, taxonomy, and retired words', () => {
    // demo-ws composes ONLY workspace-system and work-system (NOT learning-system or governance-system!).
    const badWords = `
@work-kind demo-ws-bad-words
  meaning
    says "Bad words test."
    answers "Why refused?"
  owner
    workspace @workspace demo-ws
    local-id bad-words
  knowledge
    reads [observation, any-adopter, artifact-set, retired-word]
    keeps [law]
  delivery
    words [observation]
    destination "dest"
    acceptance "ok"
`;
    const g = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/wk.ia', badWords]);
    const errs = errorsOf(g).filter((e) => e.message.includes('uncomposed-word'));
    for (const bad of ['observation', 'any-adopter', 'artifact-set', 'retired-word', 'law']) {
      expect(errs.some((e) => e.message.includes(`'${bad}'`))).toBe(true);
    }
  });

  it('9 & 10. refuses broken/out-of-scope read-refs/keep-refs and undeclared read-sources/keep-sources', () => {
    const peerWs = `
@workspace peer-ws
  meaning
    says "Peer."
    answers "Peer?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/peer @authored"]
  purpose
    says "Peer purpose."
@task peer-secret-task
  meaning
    says "Private peer task."
    answers "Peer?"
`;
    const badRefsAndSources = `
@work-kind demo-ws-bad-io
  meaning
    says "Bad IO."
    answers "Why?"
  owner
    workspace @workspace demo-ws
    local-id bad-io
  knowledge
    read-refs [@task missing-task, @task peer-secret-task]
    read-sources ["../escape.md", "docs/undeclared.md"]
    keep-refs [@task also-missing]
    keep-sources [".ia/other @authored"]
  delivery
    words [spec]
    destination "dest"
    acceptance "ok"
`;
    const g = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/peer/workspace.ia', peerWs],
      ['.ia/src/wk.ia', badRefsAndSources],
    );
    const errs = errorsOf(g);
    expect(errs.filter((e) => e.message.includes('broken-ref'))).toHaveLength(3);
    expect(errs.filter((e) => e.message.includes('undeclared-source'))).toHaveLength(3);
  });

  it('11. enforces strict delivery XOR (missing, empty words, mixed, incomplete artifact, unresolved artifact-set)', () => {
    const mk = (id: string, deliveryBlock: string) => `
@work-kind demo-ws-${id}
  meaning
    says "Delivery test ${id}."
    answers "Result?"
  owner
    workspace @workspace demo-ws
    local-id ${id}
  knowledge
    reads []
    keeps []
  delivery
${deliveryBlock}
    destination "dest"
    acceptance "ok"
`;
    const g = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [
        '.ia/src/wk.ia',
        [
          mk('del-missing', ''),
          mk('del-empty', '    words []'),
          mk('del-mixed', '    words [spec]\n    artifact-type "x"\n    artifact-set @artifact-set projection'),
          mk('del-type-only', '    artifact-type "x"'),
          mk('del-set-only', '    artifact-set @artifact-set projection'),
          mk('del-bad-set', '    artifact-type "x"\n    artifact-set @artifact-set nonexistent-genre'),
        ].join('\n'),
      ],
    );
    const errs = errorsOf(g);
    expect(errs.some((e) => e.message.includes('delivery-missing'))).toBe(true);
    expect(errs.some((e) => e.message.includes('delivery-empty-words'))).toBe(true);
    expect(errs.some((e) => e.message.includes('delivery-mixed'))).toBe(true);
    expect(errs.filter((e) => e.message.includes('delivery-incomplete-artifact'))).toHaveLength(2);
    expect(errs.some((e) => e.message.includes('delivery-invalid-artifact-set'))).toBe(true);
  });

  it('12. validates work-kind supersedes chains (admits linear same-owner replacement; refuses dangling, cross-owner, same-id, cycle, branch)', () => {
    // Valid linear replacement.
    const v1 = VALID_KIND_WORDS.replace('@work-kind demo-ws-author-spec', '@work-kind demo-ws-author-spec-v1').replace(
      'local-id author-spec',
      'local-id author-spec-v1',
    );
    const v2 = `${VALID_KIND_WORDS}
  relationships
    supersedes @work-kind demo-ws-author-spec-v1
`;
    const gValid = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/wk.ia', `${v1}\n${v2}`]);
    expect(errorsOf(gValid)).toEqual([]);

    // Dangling, branching fork, cycle, cross-owner, and same-id.
    const peerWs = `
@workspace peer-ws
  meaning
    says "Peer."
    answers "Peer?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/peer @authored"]
  purpose
    says "Peer purpose."
@work-kind peer-old
  meaning
    says "Peer old."
    answers "Peer?"
  owner
    workspace @workspace peer-ws
    local-id peer-old
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "peer"
    acceptance "ok"
`;
    const badChains = `
${v1}
@work-kind demo-ws-dangling
  meaning
    says "Dangling."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id dangling-sup
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "d"
    acceptance "ok"
  relationships
    supersedes @work-kind does-not-exist
@work-kind demo-ws-fork-a
  meaning
    says "Fork A."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id fork-a
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "d"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-author-spec-v1
@work-kind demo-ws-fork-b
  meaning
    says "Fork B."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id fork-b
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "d"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-author-spec-v1
@work-kind demo-ws-cyc-a
  meaning
    says "Cyc A."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id cyc-a
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "d"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-cyc-b
@work-kind demo-ws-cyc-b
  meaning
    says "Cyc B."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id cyc-b
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "d"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-cyc-a
@work-kind demo-ws-cross
  meaning
    says "Cross owner."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id cross-owner-sup
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "d"
    acceptance "ok"
  relationships
    supersedes @work-kind peer-old
@work-kind demo-ws-same-id
  meaning
    says "Same id."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id author-spec-v1
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "d"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-author-spec-v1
`;
    const gBad = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/peer/workspace.ia', peerWs],
      ['.ia/src/wk.ia', badChains],
    );
    const errs = errorsOf(gBad);
    expect(errs.some((e) => e.message.includes('invalid-supersedes-dangling'))).toBe(true);
    expect(errs.some((e) => e.message.includes('invalid-supersedes-cross-owner'))).toBe(true);
    expect(errs.some((e) => e.message.includes('invalid-supersedes-same-id'))).toBe(true);
    expect(errs.filter((e) => e.message.includes('invalid-supersedes-branch')).length).toBeGreaterThanOrEqual(2);
    expect(errs.filter((e) => e.message.includes('invalid-supersedes-cycle'))).toHaveLength(2);

    // Direct evaluate(graph) surfaces COMP-WORK-KIND fail outcome too.
    const report = evaluate(gBad);
    expect(report.outcome).toBe('fail');
    expect(report.verdicts.some((v) => v.check === WORK_KIND_CHECK && v.outcome === 'fail')).toBe(true);
  });
});
