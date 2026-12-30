import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KERNEL_DIGEST,
  LANGUAGE_VERSION,
  PURPOSE_UNSET_PLACEHOLDER,
  WORK_KIND_LOCAL_ID,
  WORKSPACE_NAME_PATTERN,
  buildRegistry,
  compile,
  isPurposePlaceholder,
  isPurposeUnset,
  isWorkKindLocalId,
  parse,
  parseWorkKindRef,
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
    expect(isPurposePlaceholder('')).toBe(false);
    expect(isPurposePlaceholder('Replace the __IA_PURPOSE_UNSET__ placeholder with real prose.')).toBe(false);
    expect(isPurposeUnset(undefined)).toBe(true);
    expect(isPurposeUnset('')).toBe(true);
    expect(isPurposeUnset('   ')).toBe(true);
    expect(isPurposeUnset('__IA_PURPOSE_UNSET__')).toBe(true);
    expect(isPurposeUnset('Own platform specifications.')).toBe(false);
    expect(WORK_KIND_LOCAL_ID.test('review-change')).toBe(true);
    expect(isWorkKindLocalId('extend-vocabulary-2')).toBe(true);
    expect(isWorkKindLocalId('Review-Change')).toBe(false);
    expect(isWorkKindLocalId('bad--hyphen')).toBe(false);
    expect(isWorkKindLocalId('trailing-')).toBe(false);
    expect(isWorkKindLocalId('has_underscore')).toBe(false);
    expect(isWorkKindLocalId('has#hash')).toBe(false);
    expect(WORKSPACE_NAME_PATTERN.test('atlas-apps')).toBe(true);
    expect(parseWorkKindRef('atlas-apps#change-service')).toEqual({
      workspace: 'atlas-apps',
      localId: 'change-service',
    });
    expect(parseWorkKindRef('Atlas-Apps#change-service')).toEqual({
      workspace: 'atlas-apps',
      localId: 'change-service',
    });
    expect(parseWorkKindRef('9bad#change-service')).toBeUndefined();
    expect(parseWorkKindRef('bad_ws#change-service')).toBeUndefined();
    expect(parseWorkKindRef('atlas-apps#Change-Service')).toBeUndefined();
    expect(parseWorkKindRef('atlas-apps')).toBeUndefined();
    expect(parseWorkKindRef('atlas-apps#a#b')).toBeUndefined();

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

  it('2. reports blank @workspace purpose fields as advisory WORKSPACE-PURPOSE warnings while refusing blank @work-kind fields as blocking errors', () => {
    const blankPurpose = VALID_WS.replace(
      'says "Maintain demo specifications and schema definitions."',
      'says "   "',
    ).replace('select-when "A demo specification or schema changes."', 'select-when ""');
    const blankKind = VALID_KIND_ARTIFACT.replace('artifact-type "demo-bundle"', 'artifact-type "  "').replace(
      'destination "demo release bundle"',
      'destination ""',
    );
    const g = graphOf(['.ia/src/workspace.ia', blankPurpose], ['.ia/src/work-kinds.ia', blankKind]);
    // Blank purpose fields NEVER emit blocking IA-COMP-WORK-KIND errors (workspace stays admitted).
    const wsErrors = errorsOf(g).filter((e) => e.identity === 'workspace-system/definition/workspace/demo-ws');
    expect(wsErrors).toEqual([]);
    const purposeWarnings = workspacePurposeAssessments(g).flatMap((a) => a.findings);
    expect(purposeWarnings.some((w) => w.code === WORKSPACE_PURPOSE_CODE && w.message.includes('purpose-blank'))).toBe(
      true,
    );
    expect(
      purposeWarnings.some((w) => w.code === WORKSPACE_PURPOSE_CODE && w.message.includes('purpose-blank-field')),
    ).toBe(true);
    // Blank @work-kind fields remain blocking IA-COMP-WORK-KIND errors.
    const kindBlanks = errorsOf(g).filter((e) => e.message.includes('blank-field'));
    expect(kindBlanks).toHaveLength(2);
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

  it('13. isolates invalid records so one malformed or foreign kind never revokes valid siblings or supersession chains', () => {
    const v1 = VALID_KIND_WORDS.replace('@work-kind demo-ws-author-spec', '@work-kind demo-ws-v1').replace(
      'local-id author-spec',
      'local-id v1',
    );
    const v2 = `${VALID_KIND_WORDS.replace('@work-kind demo-ws-author-spec', '@work-kind demo-ws-v2').replace(
      'local-id author-spec',
      'local-id v2',
    )}
  relationships
    supersedes @work-kind demo-ws-v1
`;
    const v3 = `${VALID_KIND_WORDS.replace('@work-kind demo-ws-author-spec', '@work-kind demo-ws-v3').replace(
      'local-id author-spec',
      'local-id v3',
    )}
  relationships
    supersedes @work-kind demo-ws-v2
`;
    // Case A: malformed `bad` supersedes v1 with empty words [] -> ONLY `bad` is refused; v1, v2, v3 stay valid!
    const badSuperseder = `${VALID_KIND_WORDS.replace('@work-kind demo-ws-author-spec', '@work-kind demo-ws-bad-sup')
      .replace('local-id author-spec', 'local-id bad-sup')
      .replace('words [spec, system]', 'words []')}
  relationships
    supersedes @work-kind demo-ws-v1
`;
    const gCaseA = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/wk.ia', `${v1}\n${v2}\n${v3}\n${badSuperseder}`],
    );
    expect(errorsOf(gCaseA).map((e) => e.identity)).toEqual(['workspace-system/definition/work-kind/demo-ws-bad-sup']);

    // Case B: foreign workspace's kind supersedes v1 -> ONLY foreign kind is refused as cross-owner; v1, v2, v3 stay valid!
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
`;
    const foreignSup = `
@work-kind peer-bad-sup
  meaning
    says "Cross-owner superseder."
    answers "?"
  owner
    workspace @workspace peer-ws
    local-id peer-bad-sup
  knowledge
    reads []
    keeps []
  delivery
    words [spec]
    destination "peer"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-v1
`;
    const gCaseB = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/wk.ia', `${v1}\n${v2}\n${v3}`],
      ['.ia/src/peer/workspace.ia', peerWs],
      ['.ia/src/peer/wk.ia', foreignSup],
    );
    expect(errorsOf(gCaseB).map((e) => e.identity)).toEqual(['workspace-system/definition/work-kind/peer-bad-sup']);

    // Case C: malformed kind sharing local-id with a valid sibling -> ONLY malformed kind is refused; valid sibling survives!
    const badDup = VALID_KIND_WORDS.replace('@work-kind demo-ws-author-spec', '@work-kind demo-ws-bad-dup').replace(
      'words [spec, system]',
      'words []',
    );
    const gCaseC = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/wk.ia', `${VALID_KIND_WORDS}\n${badDup}`]);
    expect(errorsOf(gCaseC).map((e) => e.identity)).toEqual(['workspace-system/definition/work-kind/demo-ws-bad-dup']);
  });

  it('14. accepts repository-relative descendant paths under declared composition.sources and rejects traversal or narrower peer roots', () => {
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
`;
    const descendantOk = VALID_KIND_WORDS.replace(
      'read-sources [".ia/src @authored"]',
      'read-sources [".ia/src/workspace.ia", ".ia/src/systems/workspace-system/schemas/workspace.schema.ia"]',
    ).replace('keep-sources [".ia/src @authored"]', 'keep-sources [".ia/src/work-kinds.ia"]');
    const gOk = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/peer/workspace.ia', peerWs],
      ['.ia/src/work-kinds.ia', descendantOk],
    );
    expect(errorsOf(gOk)).toEqual([]);

    const badDescendant = VALID_KIND_WORDS.replace(
      'read-sources [".ia/src @authored"]',
      'read-sources [".ia/src/peer/secret.ia", ".ia/src/../outside.md", "/abs/path.md"]',
    );
    const gBad = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/peer/workspace.ia', peerWs],
      ['.ia/src/work-kinds.ia', badDescendant],
    );
    expect(errorsOf(gBad).filter((e) => e.message.includes('undeclared-source'))).toHaveLength(3);
  });

  it('15. enforces composed-system & source closure on band-90 adopted/installed read-refs and keep-refs, and floor-only @artifact-set', () => {
    // Band-90 adopted @decision secret (uncomposed OR undeclared adopted source) must be refused for BOTH read-refs and keep-refs.
    const secretAdopted = `
@decision secret-adopted
  meaning
    says "Secret adopted decision."
  work
    title "Secret"
    status made
  decision
    question "Secret?"
    choice "yes"
`;
    const wsOnlyWorkspaceSys = VALID_WS.replace(
      'systems [@system workspace-system, @system work-system]',
      'systems [@system workspace-system]',
    );
    const escapingRefKind = `
@work-kind demo-ws-escape-ref
  meaning
    says "Attempts to reference adopted secret."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id escape-ref
  knowledge
    read-refs [@decision secret-adopted]
    keep-refs [@decision secret-adopted]
  delivery
    words [workspace]
    destination "dest"
    acceptance "ok"
`;
    // Even when workspace DOES compose work-system, an undeclared adopted source root is still refused.
    const gUndeclaredAdopted = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/adopted/other/secret.ia', secretAdopted, ADOPTED],
      ['.ia/src/wk.ia', escapingRefKind],
    );
    expect(errorsOf(gUndeclaredAdopted).filter((e) => e.message.includes('broken-ref'))).toHaveLength(2);

    // Uncomposed system on adopted record is refused even if adopted root is declared.
    const wsDeclaredAdopted = wsOnlyWorkspaceSys.replace(
      'sources [".ia/src @authored"]',
      'sources [".ia/src @authored", ".ia/adopted/other @adopted"]',
    );
    const gUncomposedAdopted = graphOf(
      ['.ia/src/workspace.ia', wsDeclaredAdopted],
      ['.ia/adopted/other/secret.ia', secretAdopted, ADOPTED],
      ['.ia/src/wk.ia', escapingRefKind],
    );
    expect(errorsOf(gUncomposedAdopted).filter((e) => e.message.includes('broken-ref'))).toHaveLength(2);

    // Composed system + explicitly declared @adopted root succeeds cleanly.
    const wsBoth = VALID_WS.replace(
      'sources [".ia/src @authored"]',
      'sources [".ia/src @authored", ".ia/adopted/other @adopted"]',
    );
    const gAllowedAdopted = graphOf(
      ['.ia/src/workspace.ia', wsBoth],
      ['.ia/adopted/other/secret.ia', secretAdopted, ADOPTED],
      ['.ia/src/wk.ia', escapingRefKind],
    );
    expect(errorsOf(gAllowedAdopted)).toEqual([]);

    // Non-floor (band-100 authored) @artifact-set shadowing floor projection is refused.
    const shadowSet = `
@artifact-set projection
  meaning
    says "Shadowed non-floor artifact set."
    answers "Should not satisfy floor-only artifact delivery."
  data
    order 99
`;
    const gShadow = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/shadow-set.ia', shadowSet],
      ['.ia/src/wk.ia', VALID_KIND_ARTIFACT],
    );
    expect(errorsOf(gShadow).some((e) => e.message.includes('delivery-invalid-artifact-set'))).toBe(true);
  });

  it('16. refuses ambiguous fallback ownership when two workspaces omit composition.sources, and allows historical superseded kinds to skip uncomposed-word', () => {
    const wsNoSrcA = `
@workspace ws-a
  meaning
    says "Workspace A."
    answers "A?"
  composition
    systems [@system workspace-system, @system work-system]
  purpose
    says "Own A."
`;
    const wsNoSrcB = `
@workspace ws-b
  meaning
    says "Workspace B."
    answers "B?"
  composition
    systems [@system workspace-system, @system work-system]
  purpose
    says "Own B."
`;
    const kindClaimingA = VALID_KIND_WORDS.replace('workspace @workspace demo-ws', 'workspace @workspace ws-a')
      .replace('    read-sources [".ia/src @authored"]\n', '')
      .replace('    keep-sources [".ia/src @authored"]\n', '');
    // Sole undeclared workspace passes cleanly.
    const gSole = graphOf(['.ia/src/ws-a.ia', wsNoSrcA], ['.ia/src/wk.ia', kindClaimingA]);
    expect(errorsOf(gSole)).toEqual([]);
    // Two undeclared workspaces sharing .ia/src fallback refuse as ambiguous foreign-owner-closure.
    const gAmbiguous = graphOf(
      ['.ia/src/ws-a.ia', wsNoSrcA],
      ['.ia/src/ws-b.ia', wsNoSrcB],
      ['.ia/src/wk.ia', kindClaimingA],
    );
    expect(errorsOf(gAmbiguous).some((e) => e.message.includes('foreign-owner-closure'))).toBe(true);

    // Historical evolution: v1 reads [observation] (from dropped learning-system), v2 supersedes v1 reading [decision],
    // v3 supersedes v2 -> all 3 admit cleanly without forcing deletion of history.
    const histV1 = `
@work-kind demo-ws-hist-v1
  meaning
    says "Old kind using learning-system."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id hist-v1
  knowledge
    reads [observation]
    keeps []
  delivery
    words [observation]
    destination "old"
    acceptance "ok"
`;
    const histV2 = `
@work-kind demo-ws-hist-v2
  meaning
    says "Updated kind using decision."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id hist-v2
  knowledge
    reads [decision]
    keeps []
  delivery
    words [decision]
    destination "new"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-hist-v1
`;
    const histV3 = `
@work-kind demo-ws-hist-v3
  meaning
    says "Current kind."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id hist-v3
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination "current"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-hist-v2
`;
    const gEvolved = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/wk.ia', `${histV1}\n${histV2}\n${histV3}`]);
    expect(errorsOf(gEvolved)).toEqual([]);

    // Reusing a retired kind's local-id is still refused across colliding kinds.
    const histReuse = histV3.replace('local-id hist-v3', 'local-id hist-v1');
    const gReuse = graphOf(['.ia/src/workspace.ia', VALID_WS], ['.ia/src/wk.ia', `${histV1}\n${histV2}\n${histReuse}`]);
    expect(errorsOf(gReuse).filter((e) => e.message.includes('duplicate-local-id'))).toHaveLength(2);
  });

  it('17. leaves private local work-kind pairs untouched and skips work-kinds-missing when a local system replaces work-kind', () => {
    const localSystem = `
@system shop
  provider "example"
  version "1.0.0"
  discriminators
    work-kind lowers to definition
      category thing
      facets [work-kind]
      schema @schema work-kind
      artifact-set product-definition
      primitive Attention
      move Observation
`;
    const localSchema = `
@schema work-kind
  lowers to definition
  sections
    must have meaning
    closed
  fields
    must have meaning.says as text
`;
    const localRecord = `
@work-kind intake
  meaning
    says "Local shop work-kind with private closed schema."
`;
    const localWs = `
@workspace shop-ws
  meaning
    says "Shop workspace."
    answers "What does shop own?"
  composition
    systems [@system workspace-system, @system shop]
    sources [".ia/src @authored"]
  purpose
    says "Own shop orders."
`;
    const baseWithoutPublicWorkKind = liveBaseInputs.filter(
      (i) => !i.path.endsWith('/work-kind.schema.ia') && !i.path.endsWith('/workspace-system/system.ia'),
    );
    const patchedWsSys = liveBaseInputs.find((i) => i.path.endsWith('/workspace-system/system.ia'))!;
    const strippedWsSys = {
      ...patchedWsSys,
      text: patchedWsSys.text
        .replace(/\n {4}work-kind lowers to definition(?:\n {6}[^\n]+)+/, '')
        .replace(/\n {4}supersede work-kind using work-kind/, '')
        .replace(', work-kind]', ']'),
    };
    const extraInputs = [
      { path: '.ia/src/systems/shop/system.ia', text: `#! ia 1.0\n${localSystem}`, location: AUTHORED },
      {
        path: '.ia/src/systems/shop/schemas/work-kind.schema.ia',
        text: `#! ia 1.0\n${localSchema}`,
        location: AUTHORED,
      },
      { path: '.ia/src/workspace.ia', text: `#! ia 1.0\n${localWs}`, location: AUTHORED },
      { path: '.ia/src/local.ia', text: `#! ia 1.0\n${localRecord}`, location: AUTHORED },
    ];
    const allInputs = [...baseWithoutPublicWorkKind, strippedWsSys, ...extraInputs];
    const parsedAll = allInputs.map((i) => ({ ...parse(i.text, i.path), location: i.location }));
    const reg = buildRegistry(parsedAll);
    expect(reg.diagnostics).toEqual([]);
    const p1 = parsedAll.flatMap((s) => compile(s.ast, reg.registry, s.location, []).records);
    const recs = parsedAll.flatMap(
      (s) =>
        compile(
          s.ast,
          reg.registry,
          s.location,
          p1.filter((r) => r.source.path !== s.ast.path),
        ).records,
    );
    const g = load(recs, reg.registry, {
      sources: allInputs,
      languageVersion: LANGUAGE_VERSION,
      kernelDigest: KERNEL_DIGEST,
      location: '',
    });
    expect(validateWorkKinds(g)).toEqual([]);
    // work-kinds-missing is skipped because local `shop` owns `work-kind`.
    expect(workspacePurposeAssessments(g)).toEqual([]);
  });

  it('18. enforces declared-root and same-mount closure for adopted/open mounted workspaces', () => {
    const libWs = `
@workspace lib
  meaning
    says "Mounted library workspace."
    answers "What does lib own?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/lib @authored"]
  purpose
    says "Own mounted library specs."
`;
    const peerWs = `
@workspace peer
  meaning
    says "Mounted peer workspace."
    answers "What does peer own?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/peer @authored"]
  purpose
    says "Own mounted peer specs."
`;
    const libKind = `
@work-kind lib-spec-draft
  meaning
    says "Draft a mounted library spec."
    answers "How are lib specs drafted?"
  owner
    workspace @workspace lib
    local-id spec-draft
  knowledge
    reads [spec]
    keeps [spec]
  delivery
    words [spec]
    destination ".ia/src/lib/"
    acceptance "Admitted spec."
`;
    const mountA = '.ia/adopted/mount-a/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const mountB = '.ia/adopted/mount-b/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    // 1. Mount's own kind inside lib's declared root -> admitted.
    const gOwn = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${mountA}/.ia/src/lib/workspace.ia`, libWs, ADOPTED],
      [`${mountA}/.ia/src/peer/workspace.ia`, peerWs, ADOPTED],
      [`${mountA}/.ia/src/lib/wk.ia`, libKind, ADOPTED],
    );
    expect(errorsOf(gOwn)).toEqual([]);

    // 2. Kind inside peer's folder claiming lib -> refused as foreign-owner-closure.
    const gPeer = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${mountA}/.ia/src/lib/workspace.ia`, libWs, ADOPTED],
      [`${mountA}/.ia/src/peer/workspace.ia`, peerWs, ADOPTED],
      [`${mountA}/.ia/src/peer/wk.ia`, libKind, ADOPTED],
    );
    expect(errorsOf(gPeer).some((e) => e.message.includes('foreign-owner-closure'))).toBe(true);

    // 3. Kind outside lib's declared roots inside the same mount -> refused as foreign-owner-closure.
    const gOutsideRoot = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${mountA}/.ia/src/lib/workspace.ia`, libWs, ADOPTED],
      [`${mountA}/.ia/src/other/wk.ia`, libKind, ADOPTED],
    );
    expect(errorsOf(gOutsideRoot).some((e) => e.message.includes('foreign-owner-closure'))).toBe(true);

    // 4. Kind in mount B claiming workspace lib from mount A -> refused as foreign-owner-closure.
    const gCrossMount = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${mountA}/.ia/src/lib/workspace.ia`, libWs, ADOPTED],
      [`${mountB}/.ia/src/lib/wk.ia`, libKind, ADOPTED],
    );
    expect(errorsOf(gCrossMount).some((e) => e.message.includes('foreign-owner-closure'))).toBe(true);
  });

  it('19. allows read-refs to composed installed system/kit records (refusing keep-refs/uncomposed), defers out-of-scope read-refs on retired kinds, and isolates invalid leaf/multi-edge kinds', () => {
    // 1. Installed public system agent & composed installed kit playbook are readable via read-refs, never keep-refs.
    const store = `.ia/distributions/store/${'a'.repeat(64)}`;
    const kitSys = `
@system demo-kit
  provider "example"
  version "1.0.0"
  describes "Demo kit."
  steward @agent demo-kit-steward
  requires
    - agent-system
    - governance-system
`;
    const kitSteward = `
@agent demo-kit-steward
  meaning
    says "Demo kit steward."
    answers "Who stewards demo-kit?"
  governance
    applies []
`;
    const kitPlaybook = `
@playbook review-steps
  meaning
    says "Review procedure in installed demo-kit."
    answers "How do we review?"
  cognition
    plan
      primary Inference
      Inference means "Check every requirement."
`;
    const wsWithKit = VALID_WS.replace(
      'systems [@system workspace-system, @system work-system]',
      'systems [@system workspace-system, @system work-system, @system agent-system, @system governance-system, @system demo-kit]',
    );
    const kindReadingKit = `
@work-kind demo-ws-kit-read
  meaning
    says "Read composed kit playbook and public steward agent."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id kit-read
  knowledge
    read-refs [@playbook review-steps, @agent public-work-system-steward]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "ok"
`;
    const gKitRead = graphOf(
      ['.ia/src/workspace.ia', wsWithKit],
      [`${store}/.ia/src/systems/demo-kit/system.ia`, kitSys, ADOPTED],
      [`${store}/.ia/src/systems/demo-kit/agents/steward.ia`, kitSteward, ADOPTED],
      [`${store}/.ia/src/systems/demo-kit/records/playbook.ia`, kitPlaybook, ADOPTED],
      ['.ia/src/wk.ia', kindReadingKit],
    );
    expect(gKitRead.nodes.has('governance-system/definition/procedure/review-steps')).toBe(true);
    expect(errorsOf(gKitRead)).toEqual([]);

    // keep-refs to installed kit playbook is STILL refused!
    const kindKeepingKit = kindReadingKit
      .replace('read-refs [@playbook review-steps, @agent public-work-system-steward]', 'reads []')
      .replace('keeps []', 'keep-refs [@playbook review-steps]');
    const gKitKeep = graphOf(
      ['.ia/src/workspace.ia', wsWithKit],
      [`${store}/.ia/src/systems/demo-kit/system.ia`, kitSys, ADOPTED],
      [`${store}/.ia/src/systems/demo-kit/agents/steward.ia`, kitSteward, ADOPTED],
      [`${store}/.ia/src/systems/demo-kit/records/playbook.ia`, kitPlaybook, ADOPTED],
      ['.ia/src/wk.ia', kindKeepingKit],
    );
    expect(errorsOf(gKitKeep).some((e) => e.message.includes('broken-ref'))).toBe(true);

    // read-refs to kit playbook when workspace does NOT compose demo-kit is STILL refused!
    const wsWithoutKit = VALID_WS.replace(
      'systems [@system workspace-system, @system work-system]',
      'systems [@system workspace-system, @system work-system, @system agent-system, @system governance-system]',
    );
    const gUncomposedKit = graphOf(
      ['.ia/src/workspace.ia', wsWithoutKit],
      [`${store}/.ia/src/systems/demo-kit/system.ia`, kitSys, ADOPTED],
      [`${store}/.ia/src/systems/demo-kit/agents/steward.ia`, kitSteward, ADOPTED],
      [`${store}/.ia/src/systems/demo-kit/records/playbook.ia`, kitPlaybook, ADOPTED],
      ['.ia/src/wk.ia', kindReadingKit],
    );
    expect(errorsOf(gUncomposedKit).some((e) => e.message.includes('broken-ref'))).toBe(true);

    // 2. Dropping learning-system does NOT break live successors when retired v1 cited an existing @observation via read-refs.
    const existingObs = `
@observation o1
  meaning
    says "Old observation."
    answers "?"
  evidence
    origin check
    actor "bot"
    observed-at "2026-10-08T00:00:00Z"
    captured-at "2026-10-08T00:00:00Z"
    workspace "demo"
    locator "work-system/contract/spec/s"
    revision "${'0'.repeat(64)}"
    bundle ".ia/obs/o1.json"
    digest "${'0'.repeat(64)}"
    availability unavailable
    move Verification
    verdict success
  interpretation
    applies "Old."
    limits "None."
    reason "Historical."
    basis inference
  retention
    status retained
`;
    const refV1 = `
@work-kind demo-ws-ref-v1
  meaning
    says "Retired kind citing observation o1."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id ref-v1
  knowledge
    read-refs [@observation o1]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "ok"
`;
    const refV2 = `
@work-kind demo-ws-ref-v2
  meaning
    says "Replacement kind."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id ref-v2
  knowledge
    reads [decision]
    keeps []
  delivery
    words [decision]
    destination ".ia/src/"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-ref-v1
`;
    const refV3 = refV2
      .replace('demo-ws-ref-v2', 'demo-ws-ref-v3')
      .replace('local-id ref-v2', 'local-id ref-v3')
      .replace('supersedes @work-kind demo-ws-ref-v1', 'supersedes @work-kind demo-ws-ref-v2');
    const gRetiredRef = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/obs.ia', existingObs],
      ['.ia/src/wk.ia', `${refV1}\n${refV2}\n${refV3}`],
    );
    expect(errorsOf(gRetiredRef)).toEqual([]);

    // 3. Leaf bad kinds with uncomposed-word or a second dangling supersede edge never revoke valid siblings/successors.
    const dupBadWord = `
@work-kind demo-ws-dup-bad
  meaning
    says "Collides local-id with ref-v3 and reads uncomposed word."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id ref-v3
  knowledge
    reads [observation]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "ok"
`;
    const gDupIsolated = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/obs.ia', existingObs],
      ['.ia/src/wk.ia', `${refV1}\n${refV2}\n${refV3}\n${dupBadWord}`],
    );
    const dupErrs = errorsOf(gDupIsolated);
    expect(dupErrs.map((e) => e.identity)).toEqual(['workspace-system/definition/work-kind/demo-ws-dup-bad']);
    expect(dupErrs[0]!.message).toContain('uncomposed-word');

    const badForkUncomposed = `
@work-kind demo-ws-bad-fork-word
  meaning
    says "Supersedes ref-v1 with uncomposed word."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id bad-fork-word
  knowledge
    reads [observation]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-ref-v1
`;
    const gForkWord = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/obs.ia', existingObs],
      ['.ia/src/wk.ia', `${refV1}\n${refV2}\n${refV3}\n${badForkUncomposed}`],
    );
    expect(errorsOf(gForkWord).map((e) => e.identity)).toEqual([
      'workspace-system/definition/work-kind/demo-ws-bad-fork-word',
    ]);

    const badForkMultiEdge = `
@work-kind demo-ws-bad-fork-multi
  meaning
    says "Supersedes ref-v1 and a missing record."
    answers "?"
  owner
    workspace @workspace demo-ws
    local-id bad-fork-multi
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "ok"
  relationships
    supersedes @work-kind demo-ws-ref-v1
    supersedes @work-kind ghost-kind
`;
    const gForkMulti = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      ['.ia/src/obs.ia', existingObs],
      ['.ia/src/wk.ia', `${refV1}\n${refV2}\n${refV3}\n${badForkMultiEdge}`],
    );
    expect(errorsOf(gForkMulti).map((e) => e.identity)).toEqual([
      'workspace-system/definition/work-kind/demo-ws-bad-fork-multi',
    ]);
  });

  it('20. isolates chained out-of-scope, uncomposed-word, cross-owner and refused-target bad kinds before duplicate and branch accounting', () => {
    const wsA = `
@workspace ws-a
  meaning
    says "Workspace A."
    answers "?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/a @authored"]
  purpose
    says "Own workspace A specifications."
`;
    const wsB = `
@workspace ws-b
  meaning
    says "Workspace B."
    answers "?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/b @authored"]
  purpose
    says "Own workspace B specifications."
`;
    const foreignSpec = `
@spec foreign-spec
  meaning
    says "Spec owned by ws-b."
    answers "?"
  work
    title "Foreign spec"
    status accepted
`;
    const foreignKind = `
@work-kind ws-b-kind
  meaning
    says "Valid kind in ws-b."
    answers "?"
  owner
    workspace @workspace ws-b
    local-id foreign-k
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/b/"
    acceptance "ok"
`;
    const validA = `
@work-kind ws-a-valid
  meaning
    says "Valid kind a."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id shared-slot
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/a/"
    acceptance "ok"
`;
    const validV1 = `
@work-kind ws-a-v1
  meaning
    says "Valid v1."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id chain-v1
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/a/"
    acceptance "ok"
`;
    const validV2 = validV1
      .replace('ws-a-v1', 'ws-a-v2')
      .replace('local-id chain-v1', 'local-id chain-v2')
      .concat('  relationships\n    supersedes @work-kind ws-a-v1\n');
    const validV3 = validV1
      .replace('ws-a-v1', 'ws-a-v3')
      .replace('local-id chain-v1', 'local-id chain-v3')
      .concat('  relationships\n    supersedes @work-kind ws-a-v2\n');

    // Row 1: b1 collides with valid a, b2 supersedes b1, both have out-of-scope keep-refs -> only b1 & b2 refused; a stays admitted.
    const badKeepB1 = `
@work-kind ws-a-b1
  meaning
    says "Bad keep-refs colliding with a."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id shared-slot
  knowledge
    reads []
    keep-refs [@spec foreign-spec]
  delivery
    words [spec]
    destination ".ia/src/a/"
    acceptance "ok"
`;
    const badKeepB2 = `
@work-kind ws-a-b2
  meaning
    says "Bad keep-refs superseding b1."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id b2-slot
  knowledge
    reads []
    keep-refs [@spec foreign-spec]
  delivery
    words [spec]
    destination ".ia/src/a/"
    acceptance "ok"
  relationships
    supersedes @work-kind ws-a-b1
`;
    const gRow1 = graphOf(
      ['.ia/src/a/ws.ia', wsA],
      ['.ia/src/b/ws.ia', wsB],
      ['.ia/src/b/spec.ia', foreignSpec],
      ['.ia/src/a/wk.ia', `${validA}\n${badKeepB1}\n${badKeepB2}`],
    );
    expect([...new Set(errorsOf(gRow1).map((e) => e.identity))].sort()).toEqual([
      'workspace-system/definition/work-kind/ws-a-b1',
      'workspace-system/definition/work-kind/ws-a-b2',
    ]);

    // Row 2: b1 supersedes v1, b2 supersedes b1, both have out-of-scope keep-refs; valid v2 supersedes v1 -> only b1 & b2 refused; v1/v2 stay admitted.
    const badForkKeepB1 = badKeepB1
      .replace('local-id shared-slot', 'local-id bad-fork-b1')
      .concat('  relationships\n    supersedes @work-kind ws-a-v1\n');
    const gRow2 = graphOf(
      ['.ia/src/a/ws.ia', wsA],
      ['.ia/src/b/ws.ia', wsB],
      ['.ia/src/b/spec.ia', foreignSpec],
      ['.ia/src/a/wk.ia', `${validV1}\n${validV2}\n${badForkKeepB1}\n${badKeepB2}`],
    );
    expect([...new Set(errorsOf(gRow2).map((e) => e.identity))].sort()).toEqual([
      'workspace-system/definition/work-kind/ws-a-b1',
      'workspace-system/definition/work-kind/ws-a-b2',
    ]);

    // Row 3 (both duplicate & fork shapes) with uncomposed word `observation`: only b1 & b2 refused; a and v1/v2/v3 stay admitted.
    const badWordB1 = badKeepB1.replace(
      'reads []\n    keep-refs [@spec foreign-spec]',
      'reads [observation]\n    keeps []',
    );
    const badWordB2 = badKeepB2.replace(
      'reads []\n    keep-refs [@spec foreign-spec]',
      'reads [observation]\n    keeps []',
    );
    const gRow3Dup = graphOf(['.ia/src/a/ws.ia', wsA], ['.ia/src/a/wk.ia', `${validA}\n${badWordB1}\n${badWordB2}`]);
    expect([...new Set(errorsOf(gRow3Dup).map((e) => e.identity))].sort()).toEqual([
      'workspace-system/definition/work-kind/ws-a-b1',
      'workspace-system/definition/work-kind/ws-a-b2',
    ]);
    const badWordForkB1 = badWordB1
      .replace('local-id shared-slot', 'local-id bad-fork-w1')
      .concat('  relationships\n    supersedes @work-kind ws-a-v1\n');
    const gRow3Fork = graphOf(
      ['.ia/src/a/ws.ia', wsA],
      ['.ia/src/a/wk.ia', `${validV1}\n${validV2}\n${validV3}\n${badWordForkB1}\n${badWordB2}`],
    );
    expect([...new Set(errorsOf(gRow3Fork).map((e) => e.identity))].sort()).toEqual([
      'workspace-system/definition/work-kind/ws-a-b1',
      'workspace-system/definition/work-kind/ws-a-b2',
    ]);

    // Row 4: b shares local-id with valid a and supersedes a kind of another workspace -> only b refused; a stays admitted.
    const badCrossOwner = `
@work-kind ws-a-cross
  meaning
    says "Collides with a and supersedes ws-b kind."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id shared-slot
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/a/"
    acceptance "ok"
  relationships
    supersedes @work-kind ws-b-kind
`;
    const gRow4 = graphOf(
      ['.ia/src/a/ws.ia', wsA],
      ['.ia/src/b/ws.ia', wsB],
      ['.ia/src/b/wk.ia', foreignKind],
      ['.ia/src/a/wk.ia', `${validA}\n${badCrossOwner}`],
    );
    expect([...new Set(errorsOf(gRow4).map((e) => e.identity))].sort()).toEqual([
      'workspace-system/definition/work-kind/ws-a-cross',
    ]);

    // Row 5: b shares local-id with valid a and supersedes refused v0 (`words []`) -> only v0 & b refused; a stays admitted.
    const refusedV0 = `
@work-kind ws-a-v0
  meaning
    says "Refused empty words."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id v0-broken
  knowledge
    reads [spec]
    keeps []
  delivery
    words []
    destination ".ia/src/a/"
    acceptance "ok"
`;
    const badRefusedTarget = `
@work-kind ws-a-after-v0
  meaning
    says "Collides with a and supersedes refused v0."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id shared-slot
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/a/"
    acceptance "ok"
  relationships
    supersedes @work-kind ws-a-v0
`;
    const gRow5 = graphOf(
      ['.ia/src/a/ws.ia', wsA],
      ['.ia/src/a/wk.ia', `${validA}\n${refusedV0}\n${badRefusedTarget}`],
    );
    expect([...new Set(errorsOf(gRow5).map((e) => e.identity))].sort()).toEqual([
      'workspace-system/definition/work-kind/ws-a-after-v0',
      'workspace-system/definition/work-kind/ws-a-v0',
    ]);

    // Control: two genuinely valid colliding siblings are STILL both refused as duplicate-local-id.
    const validTwin = validA.replace('ws-a-valid', 'ws-a-valid-twin');
    const gBothValid = graphOf(['.ia/src/a/ws.ia', wsA], ['.ia/src/a/wk.ia', `${validA}\n${validTwin}`]);
    expect([...new Set(errorsOf(gBothValid).map((e) => e.identity))].sort()).toEqual([
      'workspace-system/definition/work-kind/ws-a-valid',
      'workspace-system/definition/work-kind/ws-a-valid-twin',
    ]);
    expect(errorsOf(gBothValid).every((e) => e.message.includes('duplicate-local-id'))).toBe(true);

    // Refused read-refs/keep-refs target (`priorRefused`, e.g. schema-refused `@playbook pbad`) is eliminated in
    // Phase A2 before duplicate-id and branching checks so valid `a` and `v2` stay admitted.
    const wsAGov = wsA.replace(
      'systems [@system workspace-system, @system work-system]',
      'systems [@system workspace-system, @system work-system, @system governance-system]',
    );
    const pbad = `
@playbook pbad
  meaning
    says "Playbook missing required cognition (refused by schema in DB admission)."
    answers "?"
`;
    const dupCitingRefused = `
@work-kind ws-a-ref-bad-dup
  meaning
    says "Collides with valid a and cites refused pbad."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id shared-slot
  knowledge
    read-refs [@playbook pbad]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/a/"
    acceptance "ok"
`;
    const gRefBadDup = graphOf(
      ['.ia/src/a/ws.ia', wsAGov],
      ['.ia/src/a/pbad.ia', pbad],
      ['.ia/src/a/wk.ia', `${validA}\n${dupCitingRefused}`],
    );
    const pbadId = 'governance-system/definition/procedure/pbad';
    expect(gRefBadDup.nodes.has(pbadId)).toBe(true);
    const refDupFindings = validateWorkKinds(gRefBadDup, { priorRefused: new Set([pbadId]) }).flatMap((a) =>
      a.findings.filter((f) => f.severity === 'error'),
    );
    expect([...new Set(refDupFindings.map((e) => e.identity))]).toEqual([
      'workspace-system/definition/work-kind/ws-a-ref-bad-dup',
    ]);
    expect(refDupFindings[0]!.message).toContain('broken-ref');

    const forkCitingRefused = `
@work-kind ws-a-ref-bad-fork
  meaning
    says "Branches v1 next to valid v2 while keeping refused pbad."
    answers "?"
  owner
    workspace @workspace ws-a
    local-id bad-ref-fork
  knowledge
    reads []
    keep-refs [@playbook pbad]
  delivery
    words [spec]
    destination ".ia/src/a/"
    acceptance "ok"
  relationships
    supersedes @work-kind ws-a-v1
`;
    const gRefBadFork = graphOf(
      ['.ia/src/a/ws.ia', wsAGov],
      ['.ia/src/a/pbad.ia', pbad],
      ['.ia/src/a/wk.ia', `${validV1}\n${validV2}\n${forkCitingRefused}`],
    );
    const refForkFindings = validateWorkKinds(gRefBadFork, { priorRefused: new Set([pbadId]) }).flatMap((a) =>
      a.findings.filter((f) => f.severity === 'error'),
    );
    expect([...new Set(refForkFindings.map((e) => e.identity))]).toEqual([
      'workspace-system/definition/work-kind/ws-a-ref-bad-fork',
    ]);
    expect(refForkFindings[0]!.message).toContain('broken-ref');
  });

  it('21. allows mounted open (band 50) and adopted (band 90) workspaces to read composed system and schema contracts at band 90 (installed) and band 100 (authored) via read-refs while refusing keep-refs', () => {
    const OPEN: Location = { placement: { kind: 'open', band: 50, reach: '' }, provenance: 'workspace' };
    const openMount = `.ia/open/vendor/${'c'.repeat(64)}`;
    const adoptedMount = `.ia/adopted/lib/${'d'.repeat(64)}`;
    const storePrefix = `.ia/distributions/store/${'f'.repeat(64)}`;
    const installedInputs = liveBaseInputs.map((i) =>
      i.path.startsWith('.ia/src/floor/') ? i : { path: `${storePrefix}/${i.path}`, text: i.text, location: ADOPTED },
    );
    const installedSources = installedInputs.map((i) => ({ ...parse(i.text, i.path), location: i.location }));
    const installedReg = buildRegistry(installedSources);
    if (installedReg.diagnostics.length > 0) throw new Error(JSON.stringify(installedReg.diagnostics));
    const installedPass1 = installedSources.flatMap(
      (s) => compile(s.ast, installedReg.registry, s.location, []).records,
    );
    const installedBaseRecords = installedSources.flatMap((s) => {
      const result = compile(
        s.ast,
        installedReg.registry,
        s.location,
        installedPass1.filter((r) => r.source.path !== s.ast.path),
      );
      if (result.diagnostics.length > 0) throw new Error(JSON.stringify(result.diagnostics));
      return result.records;
    });
    const graphOfInstalled = (...entries: readonly SourceSpec[]) => {
      const added = entries.map(([p, text, loc]) => ({
        path: p,
        text: `#! ia 1.0\n${text}`,
        location: loc ?? AUTHORED,
      }));
      const pass = (pool: typeof installedBaseRecords) =>
        added.flatMap(
          (s) =>
            compile(
              parse(s.text, s.path).ast,
              installedReg.registry,
              s.location,
              pool.filter((r) => r.source.path !== s.path),
            ).records,
        );
      const compiled = pass([...installedBaseRecords, ...pass(installedBaseRecords)]);
      return load([...installedBaseRecords, ...compiled], installedReg.registry, {
        sources: [...installedInputs, ...added],
        languageVersion: LANGUAGE_VERSION,
        kernelDigest: KERNEL_DIGEST,
        location: '',
      });
    };

    const makeMountedWs = (name: string) => `
@workspace ${name}
  meaning
    says "Mounted workspace ${name}."
    answers "?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src @authored"]
  purpose
    says "Maintain ${name} specs."
`;
    const makeMountedKind = (wsName: string, mode: 'read' | 'keep') => `
@work-kind ${wsName}-contracts
  meaning
    says "Reference composed system and schema contracts."
    answers "?"
  owner
    workspace @workspace ${wsName}
    local-id read-contracts
  knowledge
    ${mode === 'read' ? 'read-refs [@system work-system, @schema workspace]\n    keeps []' : 'reads []\n    keep-refs [@system work-system]'}
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "ok"
`;
    // Open mount (band 50) reading INSTALLED band-90 composed system & schema contracts (exercises adopted/open branch) -> PASS.
    const gOpenInstalledRead = graphOfInstalled(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${openMount}/.ia/src/workspace.ia`, makeMountedWs('vendor'), OPEN],
      [`${openMount}/.ia/src/wk.ia`, makeMountedKind('vendor', 'read'), OPEN],
    );
    expect(gOpenInstalledRead.nodes.get('floor/definition/system/work-system')?.placement.kind).toBe('adopted');
    expect(gOpenInstalledRead.nodes.get('floor/definition/system/work-system')?.band).toBe(90);
    expect(gOpenInstalledRead.nodes.get('floor/contract/head/workspace')?.placement.kind).toBe('adopted');
    expect(gOpenInstalledRead.nodes.get('floor/contract/head/workspace')?.band).toBe(90);
    expect(errorsOf(gOpenInstalledRead)).toEqual([]);

    // Open mount (band 50) keep-refs to INSTALLED band-90 composed system contract -> REFUSED.
    const gOpenInstalledKeep = graphOfInstalled(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${openMount}/.ia/src/workspace.ia`, makeMountedWs('vendor'), OPEN],
      [`${openMount}/.ia/src/wk.ia`, makeMountedKind('vendor', 'keep'), OPEN],
    );
    expect(errorsOf(gOpenInstalledKeep).some((e) => e.message.includes('broken-ref'))).toBe(true);

    // Open mount (band 50) reading host authored (band 100) composed system & schema contracts -> PASS.
    const gOpenRead = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${openMount}/.ia/src/workspace.ia`, makeMountedWs('vendor'), OPEN],
      [`${openMount}/.ia/src/wk.ia`, makeMountedKind('vendor', 'read'), OPEN],
    );
    expect(errorsOf(gOpenRead)).toEqual([]);

    // Adopted mount (band 90) reading host authored (band 100) composed system & schema contracts -> PASS.
    const gAdoptedRead = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${adoptedMount}/.ia/src/workspace.ia`, makeMountedWs('lib'), ADOPTED],
      [`${adoptedMount}/.ia/src/wk.ia`, makeMountedKind('lib', 'read'), ADOPTED],
    );
    expect(errorsOf(gAdoptedRead)).toEqual([]);

    // keep-refs to composed system contract is STILL refused for both open and adopted mounts.
    const gOpenKeep = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${openMount}/.ia/src/workspace.ia`, makeMountedWs('vendor'), OPEN],
      [`${openMount}/.ia/src/wk.ia`, makeMountedKind('vendor', 'keep'), OPEN],
    );
    expect(errorsOf(gOpenKeep).some((e) => e.message.includes('broken-ref'))).toBe(true);

    const gAdoptedKeep = graphOf(
      ['.ia/src/workspace.ia', VALID_WS],
      [`${adoptedMount}/.ia/src/workspace.ia`, makeMountedWs('lib'), ADOPTED],
      [`${adoptedMount}/.ia/src/wk.ia`, makeMountedKind('lib', 'keep'), ADOPTED],
    );
    expect(errorsOf(gAdoptedKeep).some((e) => e.message.includes('broken-ref'))).toBe(true);
  });

  it('22. suppresses work-kinds-missing on a typo ownerWorkspace (@workspace ghost) while keeping it for admitted or refused sibling workspaces', () => {
    const wsBeta = `
@workspace beta-ws
  meaning
    says "Admitted sibling workspace."
    answers "?"
  composition
    systems [@system workspace-system, @system work-system]
    sources [".ia/src/beta @authored"]
  purpose
    says "Own beta specs."
`;
    const g = graphOf(
      ['.ia/src/workspace.ia', VALID_WS.replace('.ia/src @authored', '.ia/src/demo @authored')],
      ['.ia/src/beta/workspace.ia', wsBeta],
    );
    // Typo ownerWorkspace naming nonexistent `@workspace ghost` in demo's folder falls back to path -> NO work-kinds-missing on demo-ws.
    const withTypo = workspacePurposeAssessments(g, {
      unadmitted: [
        {
          identity: 'workspace-system/definition/work-kind/demo-typo',
          word: 'work-kind',
          ownerWorkspace: 'workspace-system/definition/workspace/ghost',
          path: '.ia/src/demo/wk.ia',
          band: 100,
        },
      ],
    });
    const demoWarningsTypo = withTypo
      .flatMap((a) => a.findings)
      .filter((f) => f.identity === 'workspace-system/definition/workspace/demo-ws');
    expect(demoWarningsTypo.some((f) => f.message.includes('owns no @work-kind'))).toBe(false);

    // Foreign kind in demo's folder claiming admitted `@workspace beta-ws` does NOT suppress demo-ws's work-kinds-missing warning.
    const withAdmittedForeign = workspacePurposeAssessments(g, {
      unadmitted: [
        {
          identity: 'workspace-system/definition/work-kind/foreign-beta',
          word: 'work-kind',
          ownerWorkspace: 'workspace-system/definition/workspace/beta-ws',
          path: '.ia/src/demo/wk.ia',
          band: 100,
        },
      ],
    });
    const demoWarningsForeign = withAdmittedForeign
      .flatMap((a) => a.findings)
      .filter((f) => f.identity === 'workspace-system/definition/workspace/demo-ws');
    expect(demoWarningsForeign.some((f) => f.message.includes('owns no @work-kind'))).toBe(true);

    // Kind inside a REFUSED nested `@workspace child` (e.g. two purpose sections) under demo's root does NOT suppress demo-ws's warning!
    const withRefusedChild = workspacePurposeAssessments(g, {
      unadmitted: [
        {
          identity: 'workspace-system/definition/workspace/child',
          word: 'workspace',
          name: 'child',
          path: '.ia/src/demo/child/workspace.ia',
          band: 100,
        },
        {
          identity: 'workspace-system/definition/work-kind/child-k1',
          word: 'work-kind',
          ownerWorkspace: 'workspace-system/definition/workspace/child',
          path: '.ia/src/demo/child/wk.ia',
          band: 100,
        },
      ],
    });
    const demoWarningsChild = withRefusedChild
      .flatMap((a) => a.findings)
      .filter((f) => f.identity === 'workspace-system/definition/workspace/demo-ws');
    expect(demoWarningsChild.some((f) => f.message.includes('owns no @work-kind'))).toBe(true);
  });
});
