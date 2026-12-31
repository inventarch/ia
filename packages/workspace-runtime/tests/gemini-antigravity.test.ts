import {
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { open, pathKey, type Handle } from '@inventarch/db';
import { evaluateMandateGuard } from '@inventarch/runtime';
import { runBounded } from '@tools/testing/subprocess.js';
import { adoptWorkspace, captureWorkspace } from '../src/index.js';
import {
  ANTIGRAVITY_PROSE_PROFILE,
  antigravityProseCatalog,
  GEMINI_PROSE_PROFILE,
  geminiProseCatalog,
  PROSE_EFFECT_TOOLS,
} from '../src/projection-host.js';
import { compileProjection, type ProjectionDescriptor, type ProjectionExport } from '../src/projections.js';
import { captureResources, resourceOccurrences, type ResourceFilePin, type ResourceUse } from '../src/resources.js';
import { metadataDigest, ordered, sha256 } from '../src/resource-format.js';
import { hookDeclaration } from '../src/generate/hook.js';
import { compileStandalonePlugin, generateHostSet, type StandalonePluginHost } from '../src/generate/index.js';
import { MANIFESTS, readPlugin } from '../src/host-plugin/inventory.js';
import { lowerPlugin, toolsOf } from '../src/host-plugin/lower.js';
import { pluginManifest } from '../src/host-plugin/manifest.js';
import { publicFixtureAdoption } from '../../../tools/native/public-fixture.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FIXTURE = resolve(repository, 'apps/cli/tests/fixtures/composition-workspace/.ia/src');
const NATIVE = resolve(repository, 'examples/conformance/native');
const SAMPLE = resolve(repository, 'tools/projections/fixtures/host-plugin/sample');
const temporary = mkdtempSync(join(tmpdir(), 'ia-gemini-agy-'));
const handles: Handle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
});
afterAll(() => {
  rmSync(temporary, { recursive: true, force: true });
});

const put = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(resolve(root, path)), { recursive: true });
  writeFileSync(resolve(root, path), text);
};

function openFixture(
  authored: Readonly<Record<string, string | null>> = {},
  adopted: Readonly<Record<string, string>> = {},
): { readonly root: string; readonly db: Handle; readonly within: string } {
  const base = mkdtempSync(join(temporary, 'w-'));
  const root = join(base, 'root');
  const vendor = join(base, 'vendor');
  cpSync(NATIVE, join(vendor, '.ia/src'), { recursive: true });
  for (const [path, text] of Object.entries(adopted)) put(vendor, path, text);
  cpSync(FIXTURE, join(root, '.ia/src'), { recursive: true });
  for (const [path, text] of Object.entries(authored)) {
    if (text === null) rmSync(resolve(root, path), { force: true });
    else put(root, path, text);
  }
  const db = open(root, { cache: false, adopted: [adoptWorkspace(vendor, 'foundation')] });
  handles.push(db);
  expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  return { root, db, within: db.resolveScope().token };
}

describe('PROSE_EFFECT_TOOLS and lower.ts multi-effect round-trip', () => {
  it('maps read, local-write and external-write effects cleanly', () => {
    expect(PROSE_EFFECT_TOOLS.get('read')).toEqual(['read', 'grep', 'glob']);
    expect(PROSE_EFFECT_TOOLS.get('local-write')).toEqual(['write', 'edit']);
    expect(PROSE_EFFECT_TOOLS.get('external-write')).toEqual(['bash']);
    expect(toolsOf(['read'])).toEqual(['Read', 'Grep', 'Glob']);
    expect(toolsOf(['local-write'])).toEqual(['Write', 'Edit']);
    expect(toolsOf(['external-write'])).toEqual(['Bash']);
    expect(toolsOf(['read', 'local-write', 'external-write'])).toEqual([
      'Read',
      'Grep',
      'Glob',
      'Write',
      'Edit',
      'Bash',
    ]);
  });

  it.each([
    ['Write, Edit', 'effects [local-write]'],
    ['Bash', 'effects [external-write]'],
    ['Read, Grep, Glob, Write, Edit', 'effects [read, local-write]'],
    ['Read, Grep, Glob, Write, Edit, Bash', 'effects [read, local-write, external-write]'],
  ])('lowers agent tools "%s" into %s with zero unresolved entries', (tools, expectedEffects) => {
    const pluginDir = join(mkdtempSync(join(temporary, 'lower-')), 'sample');
    cpSync(SAMPLE, pluginDir, { recursive: true });
    const agentPath = join(pluginDir, 'agents/sample-reader.md');
    writeFileSync(agentPath, readFileSync(agentPath, 'utf8').replace('tools: Read, Grep, Glob', `tools: ${tools}`));
    const plan = lowerPlugin(readPlugin(pluginDir), 'sample-kit');
    expect(plan.unresolved).toEqual([]);
    const records = plan.files.find((f) => f.path.endsWith('records/plugin.ia'))!.bytes.toString('utf8');
    expect(records).toContain(expectedEffects);
  });
});

describe('gemini and antigravity prose catalogs & generated host files', () => {
  it('exposes geminiProseCatalog and antigravityProseCatalog with native tool names and deduplication', () => {
    const gemini = geminiProseCatalog('a'.repeat(64));
    expect(gemini.profile.id).toBe(GEMINI_PROSE_PROFILE);
    expect(gemini.tools).toEqual([
      { id: 'read', name: 'read_file' },
      { id: 'glob', name: 'glob' },
      { id: 'grep', name: 'grep_search' },
      { id: 'write', name: 'write_file' },
      { id: 'edit', name: 'replace' },
      { id: 'bash', name: 'run_shell_command' },
    ]);

    const agy = antigravityProseCatalog('b'.repeat(64));
    expect(agy.profile.id).toBe(ANTIGRAVITY_PROSE_PROFILE);
    expect(agy.tools).toEqual([
      { id: 'read', name: 'view_file' },
      { id: 'glob', name: 'find_by_name' },
      { id: 'grep', name: 'grep_search' },
      { id: 'write', name: 'write_to_file' },
      { id: 'edit', name: 'replace_file_content' },
      { id: 'bash', name: 'run_command' },
    ]);
  });

  it('generates native Gemini and Antigravity workspace agents and skills with host-specific frontmatter', () => {
    const extraCapability = [
      '',
      '@capability note-editing',
      '  meaning',
      '    says "Edits workspace notes and runs checks."',
      '    answers "Which capability edits notes?"',
      '  execution',
      '    effects [read, local-write, external-write]',
      '  invocation',
      '    mode model',
      '',
    ].join('\n');
    const compositionSource =
      readFileSync(resolve(FIXTURE, 'composition.ia'), 'utf8').replace(
        '    capabilities [@capability note-reading]\n',
        '    capabilities [@capability note-reading, @capability note-editing]\n',
      ) + extraCapability;

    const { db, within } = openFixture({ '.ia/src/composition.ia': compositionSource });

    const geminiSet = generateHostSet(db, within, 'gemini');
    expect(geminiSet.files.map((f) => f.path)).toContain('.gemini/agents/reviewer.md');
    expect(geminiSet.files.some((f) => f.path.startsWith('.gemini/skills/'))).toBe(true);
    const geminiAgent = geminiSet.files.find((f) => f.path === '.gemini/agents/reviewer.md')!.text;
    expect(geminiAgent.split('\n').slice(0, 5)).toEqual([
      '---',
      'name: "reviewer"',
      'description: "Reviews the demo workspace\'s notes and reports what it finds."',
      'tools: [read_file, grep_search, glob, write_file, replace, run_shell_command]',
      '---',
    ]);

    const agySet = generateHostSet(db, within, 'antigravity');
    expect(agySet.files.map((f) => f.path)).toContain('.agents/agents/reviewer.md');
    expect(agySet.files.some((f) => f.path.startsWith('.agents/skills/'))).toBe(true);
    const agyAgent = agySet.files.find((f) => f.path === '.agents/agents/reviewer.md')!.text;
    expect(agyAgent.split('\n').slice(0, 7)).toEqual([
      '---',
      'name: "reviewer"',
      'description: "Reviews the demo workspace\'s notes and reports what it finds."',
      'subagent: true',
      'mainAgent: false',
      'tools: [view_file, grep_search, find_by_name, write_to_file, replace_file_content, run_command]',
      '---',
    ]);
    expect(agyAgent).not.toContain('\nmodel:');
    expect(agyAgent).not.toContain('\ncolor:');
  });

  it('compiles prose projections for gemini and antigravity plugins and workspaces', () => {
    const foundation = publicFixtureAdoption(repository);
    const base = mkdtempSync(join(temporary, 'proj-'));
    const src = join(base, 'source');
    const proj = join(base, 'project');
    cpSync(join(repository, 'tools/projections/fixtures/synthetic-review'), src, { recursive: true });
    mkdirSync(proj);
    const adopted = [foundation, adoptWorkspace(src, 'review')];
    const capture = captureWorkspace(proj, 'project', { adopted });
    const reader = open(proj, { cache: false, adopted });
    handles.push(reader);
    const inventory = resourceOccurrences(capture);
    const owner = (name: string) => inventory.occurrences.find((o) => o.identity.endsWith('/' + name))!;
    const capability = owner('fictional-review');
    const method = owner('fictional-review-method');
    const paths = ['references/review-guide.md', 'references/examples/note.md'];
    const pins: ResourceFilePin[] = paths.map((path) => {
      const bytes = readFileSync(join(src, path));
      return {
        key: { source: capability.source, revision: capability.revision, path },
        bytes: bytes.length,
        sha256: sha256(bytes),
        mediaType: 'text/markdown',
        encoding: 'utf8',
      };
    });
    const uses: ResourceUse[] = pins.map((pin, index) => ({
      key: pin.key,
      role: index ? 'example' : 'body',
      order: 0,
      required: true,
      delivery: index ? 'installed-reference' : 'inline',
    }));
    const resources = captureResources(capture, {
      roots: [{ source: capability.source, revision: capability.revision, root: src }],
      files: pins,
      associations: [capability, method].map((o) => ({ owner: o, resources: uses })),
    });

    for (const [host, makeCatalog, expectedManifest] of [
      ['gemini', geminiProseCatalog, 'gemini-extension.json'],
      ['antigravity', antigravityProseCatalog, 'plugin.json'],
    ] as const) {
      const catalog = makeCatalog('c'.repeat(64));
      const exports: ProjectionExport[] = [
        {
          id: 'reviewer',
          outputName: 'fictional-reviewer',
          profile: catalog.profile.id,
          required: true,
          description: 'Review fictional notes using captured evidence.',
          requirements: [],
          target: owner('fictional-reviewer'),
          resources: [],
          presentation: {
            kind: 'agent',
            agent: owner('fictional-reviewer'),
            agentProfile: owner('fictional-review-profile'),
            voice: owner('fictional-concise'),
            mandate: owner('fictional-read-only'),
            model: 'inherit',
            tools: ['read', 'grep', 'glob'],
            delegates: [],
          },
        },
      ];
      const body = {
        format: 'ia.projection-descriptor.v1' as const,
        sourceRevisions: inventory.sourceRevisions,
        product: 'plugin' as const,
        profiles: [catalog.profile],
        exports: ordered(exports, (e) => e.id),
        resourcesDigest: resources.digest,
        inventoryDigest: 'd'.repeat(64),
      };
      const descriptor: ProjectionDescriptor = { ...body, digest: metadataDigest(body) };
      const res = compileProjection(capture, descriptor, resources, {
        reader,
        within: reader.resolveScope().token,
        allowedResources: pins.map((p) => p.key),
        expectedResourcesDigest: resources.digest,
        inventoryDigest: descriptor.inventoryDigest,
        catalog,
        name: 'fictional-review',
        version: '0.1.0',
      });
      expect(res.status, host).toBe('compiled');
      if (res.status !== 'compiled') throw new Error(host);
      expect(res.files.map((f) => f.path)).toContain(expectedManifest);
      const agentContent = res.files.find((f) => f.path === 'agents/fictional-reviewer.md')!.content;
      if (host === 'antigravity') {
        expect(agentContent).toContain(
          'subagent: true\nmainAgent: false\ntools: [view_file, grep_search, find_by_name]\n',
        );
        expect(agentContent).not.toContain('model:');
      } else {
        expect(agentContent).toContain('tools: [read_file, grep_search, glob]\n');
      }
    }
  });
});

describe('Track 2B: standalone plugin manifests & zero-IA-dependency compiler', () => {
  it('emits host-native manifest schemas for gemini and strict keys only for antigravity', () => {
    expect(MANIFESTS.gemini).toBe('gemini-extension.json');
    expect(MANIFESTS.antigravity).toBe('plugin.json');

    const product = {
      name: 'demo-kit',
      displayName: 'Demo Kit',
      version: '1.2.3',
      description: 'Standalone demo kit.',
      author: 'InventArch',
      license: 'Apache-2.0',
      keywords: ['ia', 'demo'],
      shortDescription: 'Short demo',
      category: 'Developer Tools',
    };
    expect(pluginManifest(product, 'gemini')).toEqual({
      name: 'demo-kit',
      version: '1.2.3',
      description: 'Standalone demo kit.',
      contextFileName: 'GEMINI.md',
      skills: './skills/',
    });
    const agyManifest = pluginManifest(product, 'antigravity');
    expect(Object.keys(agyManifest)).toEqual(['name', 'displayName', 'version', 'description', 'author']);
    expect(agyManifest).toEqual({
      name: 'demo-kit',
      displayName: 'Demo Kit',
      version: '1.2.3',
      description: 'Standalone demo kit.',
      author: { name: 'InventArch' },
    });
  });

  it('compiles >4 capabilities into bounded router skills, OPAL references, governance rules, native agents, and working @hook guards', async () => {
    const capRecords = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']
      .map((slug, idx) =>
        [
          `@playbook pb-${slug}`,
          '  meaning',
          `    says "Playbook for ${slug}."`,
          `    answers "How does ${slug} run?"`,
          '  cognition',
          '    orient',
          '      primary Memory',
          `      Memory means "Inspect ${slug} inputs first."`,
          '    plan',
          '      primary Inference',
          `      Inference means "Plan ${slug} verification steps."`,
          '    act',
          '      primary Decision',
          `      Decision means "Apply ${slug} changes carefully."`,
          '    learn',
          '      primary Learning',
          `      Learning means "Record ${slug} outcomes."`,
          '',
          `@capability cap-${slug}`,
          '  meaning',
          `    says "Capability ${slug} (${idx + 1}) for standalone compilation."`,
          `    answers "When should ${slug} run?"`,
          '  composition',
          `    playbooks [@playbook pb-${slug}]`,
          '  execution',
          `    effects [${idx % 2 === 0 ? 'read' : 'read, local-write'}]`,
          '',
        ].join('\n'),
      )
      .join('\n');

    const governanceAndHooks = [
      '#! ia 1.0',
      '',
      '@law standalone-no-secrets',
      '  meaning',
      '    says "Never commit plaintext secrets into docs or source files."',
      '    answers "What is forbidden?"',
      '  governance',
      '    severity blocking',
      '    forbids "Plaintext credentials in tracked files."',
      '',
      '@convention standalone-naming',
      '  meaning',
      '    says "Use kebab-case names for generated artifacts."',
      '    answers "How are artifacts named?"',
      '  governance',
      '    severity advisory',
      '    requires "Lowercase kebab-case identifiers."',
      '',
      '@hook protect-frozen-docs',
      '  meaning',
      '    says "Protects frozen docs from direct agent edits."',
      '    answers "Which paths are blocked?"',
      '  hook',
      '    event PreToolUse',
      '    tools [Write, Edit, MultiEdit]',
      '    paths ["frozen/**/", "**/**/**/**/**/slow*slow*slow*slow*end"]',
      '    message "Frozen docs are read-only; propose a migration instead."',
      '',
      '@mandate frozen-docs-mandate',
      '  meaning',
      '    says "Frozen docs permit observation only."',
      '    answers "What moves are allowed under frozen/?"',
      '  governance',
      '    requires "Claim no host permission or execution from this mandate."',
      '  authority',
      '    moves [Observation]',
      '    covers ["frozen/"]',
      '',
      capRecords,
    ].join('\n');

    // Single-kit style (no @workspace record, >4 capabilities): emits ONE router skill.
    const kitFixture = openFixture({
      '.ia/src/workspace.ia': null,
      '.ia/src/kit-standalone.ia': governanceAndHooks,
    });

    for (const host of [
      'claude',
      'codex',
      'gemini',
      'antigravity',
    ] as const satisfies readonly StandalonePluginHost[]) {
      const files = compileStandalonePlugin(kitFixture.db, kitFixture.within, {
        host,
        fallbackName: 'mega-kit---',
        fallbackVersion: '0.5.0',
      });
      const paths = files.map((f) => f.path);
      expect(paths, host).toContain(MANIFESTS[host]);

      const skillFiles = files.filter((f) => f.path.endsWith('/SKILL.md'));
      expect(skillFiles.length, `${host} skill ceiling`).toBe(1);
      expect(skillFiles[0]!.path).toBe('skills/mega/SKILL.md');

      const routerText = skillFiles[0]!.bytes.toString('utf8');
      expect(routerText).toContain(
        host === 'gemini' ? '`read_file`' : host === 'antigravity' ? '`view_file`' : '`Read`',
      );
      expect(routerText).not.toMatch(/\bia_method\b|\bia_session\b|\bia_catalogue\b|\bia position\b/);

      const refFiles = files.filter((f) => f.path.startsWith('skills/mega/references/'));
      expect(refFiles).toHaveLength(7);
      const alphaRef = files.find((f) => f.path === 'skills/mega/references/cap-alpha.md')!.bytes.toString('utf8');
      expect(alphaRef).toContain('## Orient');
      expect(alphaRef).toContain('Inspect alpha inputs first.');
      expect(alphaRef).toContain('## Plan');
      expect(alphaRef).toContain('## Act');
      expect(alphaRef).toContain('## Learn');
      expect(alphaRef).toContain('## Governing Rules');
      expect(alphaRef).toContain('standalone-no-secrets');

      if (host === 'gemini') {
        expect(paths).toContain('GEMINI.md');
        expect(paths).toContain('hooks/hooks.json');
        expect(paths).toContain('scripts/guard.mjs');
        const hooksJson = JSON.parse(files.find((f) => f.path === 'hooks/hooks.json')!.bytes.toString('utf8'));
        expect(hooksJson.hooks.BeforeTool[0].matcher).toBe('^(write_file|replace)$');
        const geminiMatcher = new RegExp(hooksJson.hooks.BeforeTool[0].matcher);
        expect(geminiMatcher.test('write_file')).toBe(true);
        expect(geminiMatcher.test('replace')).toBe(true);
        expect(geminiMatcher.test('mcp__server__write_file')).toBe(false);
        expect(geminiMatcher.test('search_and_replace')).toBe(false);
        expect(geminiMatcher.test('replace_all')).toBe(false);
        expect(hooksJson.hooks.BeforeTool[0].hooks[0]).toMatchObject({
          type: 'command',
          command: 'node "${extensionPath}/scripts/guard.mjs"',
          timeout: 10000,
        });
      } else if (host === 'antigravity') {
        expect(paths).toContain('rules/AGENTS.md');
        expect(paths).toContain('hooks.json');
        expect(paths).toContain('scripts/guard.mjs');
        const hooksJson = JSON.parse(files.find((f) => f.path === 'hooks.json')!.bytes.toString('utf8'));
        expect(hooksJson['ia-guard'].PreToolUse[0].matcher).toBe(
          'write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file',
        );
        expect(hooksJson['ia-guard'].PreToolUse[0].hooks[0]).toMatchObject({
          type: 'command',
          command: 'node ./scripts/guard.mjs',
          timeout: 10,
        });
        const agentText = files.find((f) => f.path === 'agents/reviewer.md')!.bytes.toString('utf8');
        expect(agentText).toContain(
          'subagent: true\nmainAgent: false\ntools: [view_file, grep_search, find_by_name]\n',
        );
      } else if (host === 'claude') {
        expect(paths).toContain('hooks/hooks.json');
        expect(paths).toContain('scripts/guard.mjs');
        const hooksJson = JSON.parse(files.find((f) => f.path === 'hooks/hooks.json')!.bytes.toString('utf8'));
        expect(hooksJson.hooks.PreToolUse[0].hooks[0].timeout).toBe(10);
      }
    }

    // Execute the compiled zero-dependency scripts/guard.mjs against mock stdin payloads for Claude, Gemini, and Antigravity!
    const agyFiles = compileStandalonePlugin(kitFixture.db, kitFixture.within, {
      host: 'antigravity',
      fallbackName: 'mega-kit',
    });
    const guardPath = join(temporary, 'compiled-guard.mjs');
    writeFileSync(guardPath, agyFiles.find((f) => f.path === 'scripts/guard.mjs')!.bytes);

    const fakeWorkspace = join(temporary, 'guard-ws');
    mkdirSync(join(fakeWorkspace, 'frozen'), { recursive: true });
    mkdirSync(join(fakeWorkspace, 'src'), { recursive: true });

    const runGuardRaw = async (rawInput: string) => {
      const res = await runBounded(process.execPath, [guardPath], {
        cwd: fakeWorkspace,
        input: rawInput,
        timeoutMs: 10_000,
      });
      expect(res.status, res.stderr).toBe(0);
      return res.stdout.trim() ? JSON.parse(res.stdout) : {};
    };
    const runGuard = (payload: unknown) => runGuardRaw(JSON.stringify(payload));

    // Antigravity PreToolUse deny & allow across documented IDE tools (write_to_file, replace_file_content, multi_replace_file_content) and 2.0/CLI tools
    for (const [name, args] of [
      ['write_to_file', { TargetFile: join(fakeWorkspace, 'frozen/spec.md'), CodeContent: 'x' }],
      ['replace_file_content', { TargetFile: join(fakeWorkspace, 'frozen/nested/spec.md') }],
      ['multi_replace_file_content', { TargetFile: join(fakeWorkspace, 'frozen/spec.md'), ReplacementChunks: [] }],
      ['write_file', { Path: join(fakeWorkspace, 'frozen/spec.md') }],
      ['edit_file', { TargetFile: join(fakeWorkspace, 'frozen/spec.md') }],
    ] as const) {
      expect(await runGuard({ cwd: fakeWorkspace, toolCall: { name, args } }), name).toEqual({
        decision: 'deny',
        reason: expect.stringMatching(/^IA-HOOK-NOT-MANDATED: .*Frozen docs are read-only/),
      });
    }
    expect(
      await runGuard({
        cwd: fakeWorkspace,
        toolCall: {
          name: 'replace_file_content',
          args: { TargetFile: join(fakeWorkspace, 'src/open.md') },
        },
      }),
    ).toEqual({ decision: 'allow' });

    // Pathological repeated * / ** selection runs in linear time (well under 1s, never hitting the 10s timeout)
    const slowCandidate = `${Array.from({ length: 18 }, (_, i) => `seg${i}`).join('/')}/${'slow_'.repeat(30)}nope.md`;
    const started = Date.now();
    expect(
      await runGuard({
        cwd: fakeWorkspace,
        toolCall: { name: 'write_to_file', args: { TargetFile: join(fakeWorkspace, slowCandidate) } },
      }),
    ).toEqual({ decision: 'allow' });
    expect(Date.now() - started).toBeLessThan(2_000);

    // Symlink into protected frozen/ folder is refused with IA-HOOK-PATH-UNSAFE
    const symLinkDir = join(fakeWorkspace, 'src/escape-link');
    symlinkSync(join(fakeWorkspace, 'frozen'), symLinkDir, 'junction');
    expect(
      await runGuard({
        cwd: fakeWorkspace,
        toolCall: { name: 'write_to_file', args: { TargetFile: join(symLinkDir, 'bypass.md') } },
      }),
    ).toEqual({
      decision: 'deny',
      reason: expect.stringMatching(/^IA-HOOK-PATH-UNSAFE:/),
    });

    // Hard link from unguarded src/ into guarded frozen/ is refused with IA-HOOK-PATH-UNSAFE (nlink > 1)
    const guardedSecret = join(fakeWorkspace, 'frozen/secret.md');
    writeFileSync(guardedSecret, 'locked\n');
    const hardlinkBypass = join(fakeWorkspace, 'src/hardlink-bypass.md');
    linkSync(guardedSecret, hardlinkBypass);
    expect(lstatSync(hardlinkBypass).nlink).toBeGreaterThan(1);
    expect(
      await runGuard({
        cwd: fakeWorkspace,
        toolCall: { name: 'write_to_file', args: { TargetFile: hardlinkBypass } },
      }),
    ).toEqual({
      decision: 'deny',
      reason: 'IA-HOOK-PATH-UNSAFE: A file with more than one link is refused: another of its names may be guarded',
    });

    // Installation-state paths (.ia/distributions.lock.json, .ia/distributions, .ia/distributions/**) are refused
    // with IA-HOOK-PROJECTION-MANAGED even when no authored @hook selects them
    for (const installRel of [
      '.ia/distributions.lock.json',
      '.ia/distributions',
      '.ia/distributions/hosts/gemini-projection.json',
    ] as const) {
      expect(
        await runGuard({
          cwd: fakeWorkspace,
          toolCall: { name: 'write_to_file', args: { TargetFile: join(fakeWorkspace, installRel) } },
        }),
        installRel,
      ).toEqual({
        decision: 'deny',
        reason: 'IA-HOOK-PROJECTION-MANAGED: Use the owning command for generated installation state',
      });
    }

    // Valid edit JSON over 1 MiB targeting an otherwise-allowed path fails closed at the 1 MiB cap
    const oversizedValidJson = JSON.stringify({
      cwd: fakeWorkspace,
      toolCall: {
        name: 'write_to_file',
        args: {
          TargetFile: join(fakeWorkspace, 'src/open.md'),
          CodeContent: 'a'.repeat(1024 * 1024 + 64),
        },
      },
    });
    expect(JSON.parse(oversizedValidJson)).toBeTruthy();
    expect(await runGuardRaw(oversizedValidJson)).toEqual({
      decision: 'deny',
      reason: 'IA-HOOK-INPUT-INVALID: Input exceeds 1 MiB',
    });

    // Malformed, empty, or incomplete stdin fails closed with IA-HOOK-INPUT-INVALID
    for (const bad of [
      '',
      '{',
      '{}',
      '[]',
      JSON.stringify({ cwd: fakeWorkspace, toolCall: { name: 'write_to_file', args: {} } }),
      JSON.stringify({
        cwd: fakeWorkspace,
        toolCall: { name: 'multi_replace_file_content', args: { TargetFile: join(fakeWorkspace, 'src/open.md') } },
      }),
    ]) {
      expect(await runGuardRaw(bad)).toEqual({
        decision: 'deny',
        reason: expect.stringMatching(/^IA-HOOK-INPUT-INVALID:/),
      });
    }

    // Gemini BeforeTool deny & allow
    expect(
      await runGuard({
        hook_event_name: 'BeforeTool',
        cwd: fakeWorkspace,
        tool_name: 'replace',
        tool_input: { file_path: join(fakeWorkspace, 'frozen/spec.md') },
      }),
    ).toEqual({
      decision: 'deny',
      reason: expect.stringMatching(/^IA-HOOK-NOT-MANDATED: .*Frozen docs are read-only/),
    });
    expect(
      await runGuard({
        hook_event_name: 'BeforeTool',
        cwd: fakeWorkspace,
        tool_name: 'write_file',
        tool_input: { file_path: join(fakeWorkspace, 'src/open.md') },
      }),
    ).toEqual({ decision: 'allow' });

    // Claude PreToolUse deny & allow
    expect(
      await runGuard({
        hook_event_name: 'PreToolUse',
        cwd: fakeWorkspace,
        tool_name: 'Write',
        tool_input: { file_path: join(fakeWorkspace, 'frozen/spec.md') },
      }),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringMatching(/^IA-HOOK-NOT-MANDATED: .*Frozen docs are read-only/),
      },
    });
    expect(
      await runGuard({
        hook_event_name: 'PreToolUse',
        cwd: fakeWorkspace,
        tool_name: 'Write',
        tool_input: { file_path: join(fakeWorkspace, 'src/open.md') },
      }),
    ).toEqual({});

    // Seated workspace with @mandate governance: main session (@agent demo) allowed under docs/** (docs-mandate grants Synthesis),
    // denied under restricted/** when demo-mandate only grants Observation, and reviewer subagent denied under both.
    const observingWorkspace = readFileSync(resolve(FIXTURE, 'workspace.ia'), 'utf8').replace(
      'moves [Observation, Verification, Synthesis, Delegation, Execution]',
      'moves [Observation]',
    );
    const seatedMandateFixture = openFixture({
      '.ia/src/workspace.ia': observingWorkspace,
      '.ia/src/kit-standalone.ia': governanceAndHooks,
    });
    const seatedFiles = compileStandalonePlugin(seatedMandateFixture.db, seatedMandateFixture.within, {
      host: 'antigravity',
      bindings: {
        'work.alpha': { kit: 'mega', capability: 'cap-alpha' },
        'knowledge.beta': { kit: 'mega', capability: 'cap-beta' },
        'delivery.gamma': { kit: 'mega', capability: 'cap-gamma' },
      },
    });
    const seatedGuardPath = join(temporary, 'seated-guard.mjs');
    writeFileSync(seatedGuardPath, seatedFiles.find((f) => f.path === 'scripts/guard.mjs')!.bytes);
    const runSeatedGuard = async (payload: unknown) => {
      const res = await runBounded(process.execPath, [seatedGuardPath], {
        cwd: fakeWorkspace,
        input: JSON.stringify(payload),
        timeoutMs: 10_000,
      });
      expect(res.status, res.stderr).toBe(0);
      return JSON.parse(res.stdout);
    };
    // Main session acts as @agent demo: allowed in docs/ (docs-mandate Synthesis), denied in restricted/ (Observation only)
    expect(
      await runSeatedGuard({
        cwd: fakeWorkspace,
        toolCall: { name: 'write_to_file', args: { TargetFile: join(fakeWorkspace, 'docs/guide.md') } },
      }),
    ).toEqual({ decision: 'allow' });
    expect(
      await runSeatedGuard({
        cwd: fakeWorkspace,
        toolCall: { name: 'write_to_file', args: { TargetFile: join(fakeWorkspace, 'restricted/plan.md') } },
      }),
    ).toEqual({
      decision: 'deny',
      reason: expect.stringMatching(/^IA-HOOK-NOT-MANDATED:/),
    });
    // Subagent reviewer denied in docs/ (IA-HOOK-NOT-MANDATED), unknown subagent stranger denied (IA-HOOK-IDENTITY-UNAVAILABLE)
    expect(
      await runSeatedGuard({
        cwd: fakeWorkspace,
        agentId: 'sub-1',
        agentType: 'reviewer',
        toolCall: { name: 'write_to_file', args: { TargetFile: join(fakeWorkspace, 'docs/guide.md') } },
      }),
    ).toEqual({
      decision: 'deny',
      reason: expect.stringMatching(/^IA-HOOK-NOT-MANDATED:/),
    });
    expect(
      await runSeatedGuard({
        cwd: fakeWorkspace,
        agentId: 'sub-2',
        agentType: 'stranger',
        toolCall: { name: 'write_to_file', args: { TargetFile: join(fakeWorkspace, 'docs/guide.md') } },
      }),
    ).toEqual({
      decision: 'deny',
      reason: expect.stringMatching(/^IA-HOOK-IDENTITY-UNAVAILABLE:/),
    });
    const seatedSkills = seatedFiles.filter((f) => f.path.endsWith('/SKILL.md')).map((f) => f.path);
    expect(seatedSkills.length).toBeLessThanOrEqual(4);
    expect(seatedSkills).toEqual([
      'skills/delivery/SKILL.md',
      'skills/demo-capabilities/SKILL.md',
      'skills/knowledge/SKILL.md',
      'skills/work/SKILL.md',
    ]);
  });

  it('keeps the compiled standalone guard in step with evaluateMandateGuard across .ia/src, band-90 system folders, and band-10 floor', async () => {
    const baseWorkspaceIa = readFileSync(resolve(FIXTURE, 'workspace.ia'), 'utf8');
    const baseHooksIa = readFileSync(resolve(FIXTURE, 'hooks.ia'), 'utf8');
    const iaSrcHook = [
      '',
      '@hook protect-ia-src',
      '  meaning',
      '    says "Guard .ia/src records with the governing workspace mandate."',
      '    answers "Which native source paths are guarded?"',
      '  hook',
      '    event PreToolUse',
      '    tools [Write, Edit, MultiEdit]',
      '    paths [".ia/src/**"]',
      '    message "Authoring under .ia/src requires a Synthesis mandate."',
      '',
    ].join('\n');

    const candidatePaths = [
      '.ia/src/workspace.ia',
      '.ia/src/systems/agent-system/new.ia',
      '.ia/src/systems/work-system/new.ia',
      '.ia/src/floor/new.ia',
      'docs/guide.md',
      'restricted/plan.md',
      'src/unselected.md',
    ] as const;

    const actors = [
      { label: 'main', agentId: undefined, agentType: undefined },
      { label: 'reviewer', agentId: 'sub-rev', agentType: 'reviewer' },
      { label: 'stranger', agentId: 'sub-unk', agentType: 'stranger' },
    ] as const;

    const wsDir = join(temporary, 'parity-ws');
    mkdirSync(join(wsDir, '.ia/src'), { recursive: true });

    for (const [modeLabel, movesLine] of [
      ['narrowed-observation', 'moves [Observation]'],
      ['full-synthesis', 'moves [Observation, Verification, Synthesis, Delegation, Execution]'],
    ] as const) {
      const { db, within } = openFixture({
        '.ia/src/workspace.ia': baseWorkspaceIa.replace(
          'moves [Observation, Verification, Synthesis, Delegation, Execution]',
          movesLine,
        ),
        '.ia/src/hooks.ia': baseHooksIa + iaSrcHook,
      });

      const geminiFiles = compileStandalonePlugin(db, within, { host: 'gemini' });
      const guardPath = join(temporary, `parity-guard-${modeLabel}.mjs`);
      writeFileSync(guardPath, geminiFiles.find((f) => f.path === 'scripts/guard.mjs')!.bytes);

      const declaredHooks = db
        .records({ within })
        .filter((n) => n.discriminator === 'hook' && n.band === 100)
        .sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0))
        .map((n) => hookDeclaration(n));

      for (const actor of actors) {
        const results = await Promise.all(
          candidatePaths.map(async (relPath) => {
            let expected: { decision: 'allow' } | { decision: 'deny'; reason: string } = { decision: 'allow' };
            for (const hook of declaredHooks) {
              const verdict = evaluateMandateGuard(db, within, {
                hook,
                tool: 'Write',
                paths: [relPath],
                ...(actor.agentId !== undefined ? { agentId: actor.agentId, agentType: actor.agentType } : {}),
                fold: pathKey,
              });
              if (!verdict.allowed) {
                expected = { decision: 'deny', reason: `${verdict.code}: ${verdict.message}` };
                break;
              }
            }
            const res = await runBounded(process.execPath, [guardPath], {
              cwd: wsDir,
              input: JSON.stringify({
                hook_event_name: 'BeforeTool',
                cwd: wsDir,
                tool_name: 'write_file',
                tool_input: { file_path: join(wsDir, relPath) },
                ...(actor.agentId !== undefined ? { agent_id: actor.agentId, agent_type: actor.agentType } : {}),
              }),
              timeoutMs: 10_000,
            });
            expect(res.status, `${modeLabel}/${actor.label}/${relPath}: ${res.stderr}`).toBe(0);
            const actual = JSON.parse(res.stdout) as { decision: string; reason?: string };
            return { relPath, actual, expected };
          }),
        );

        for (const { relPath, actual, expected } of results) {
          expect(actual, `${modeLabel}/${actor.label}/${relPath}`).toEqual(expected);
        }

        if (modeLabel === 'narrowed-observation' && actor.label === 'main') {
          for (const iaPath of [
            '.ia/src/workspace.ia',
            '.ia/src/systems/agent-system/new.ia',
            '.ia/src/floor/new.ia',
          ] as const) {
            const row = results.find((r) => r.relPath === iaPath)!;
            expect(row.actual).toEqual({
              decision: 'deny',
              reason: expect.stringMatching(/^IA-HOOK-NOT-MANDATED:/),
            });
          }
        }
      }
    }
  });

  it('keeps the compiled standalone guard in step with evaluateMandateGuard on the words an edit writes', async () => {
    const workspaceIa = readFileSync(resolve(FIXTURE, 'workspace.ia'), 'utf8');
    const hooksIa =
      readFileSync(resolve(FIXTURE, 'hooks.ia'), 'utf8') +
      [
        '',
        '@hook protect-ia-src',
        '  meaning',
        '    says "Guard .ia/src records with the governing workspace mandate."',
        '    answers "Which native source paths are guarded?"',
        '  hook',
        '    event PreToolUse',
        '    tools [Write, Edit, MultiEdit]',
        '    paths [".ia/src/**"]',
        '    message "Authoring under .ia/src requires a Synthesis mandate."',
        '',
      ].join('\n');
    // The conformance corpus predates `authority.words`; the repository's own schema declares it.
    const mandateSchema = '.ia/src/systems/agent-system/schemas/mandate.schema.ia';
    const SCOPE = 'scope [@workspace demo]';
    const mandate = (name: string, ...authority: readonly string[]): string =>
      [
        '',
        `@mandate ${name}`,
        '  meaning',
        '    says "A word limit in the demo workspace."',
        '    answers "Which words may be authored here?"',
        '  governance',
        '    requires "Claim no host permission or execution from this mandate."',
        '  authority',
        ...authority.map((line) => `    ${line}`),
        '',
      ].join('\n');
    // Admission holds the fixture's own records to the same limits, so every allow-list names their words.
    const HELD = [
      ...new Set(
        ['composition.ia', 'hooks.ia', 'playbook.ia', 'workspace.ia'].flatMap((file) =>
          [...readFileSync(resolve(FIXTURE, file), 'utf8').matchAll(/^@([a-z-]+) /gm)].map((match) => match[1]!),
        ),
      ),
    ].join(', ');
    const limits: readonly (readonly [string, string])[] = [
      ['allowed', workspaceIa.replace(SCOPE, `${SCOPE}\n    words [${HELD}, task]`)],
      ['excluded', workspaceIa.replace(SCOPE, `${SCOPE}\n    excluded-words [decision]`)],
      [
        'both',
        workspaceIa.replace(SCOPE, `${SCOPE}\n    words [${HELD}, task, decision]\n    excluded-words [decision]`),
      ],
      ['ceiling', workspaceIa + mandate('word-ceiling', 'moves [Synthesis]', SCOPE, `words [${HELD}, task]`)],
      [
        'pooled',
        workspaceIa.replace(SCOPE, `${SCOPE}\n    words [${HELD}, plan]`) +
          mandate('more-words', 'participant @agent demo', 'moves [Synthesis]', SCOPE, `words [${HELD}, task]`),
      ],
      ['none', workspaceIa],
    ];

    const wsDir = join(temporary, 'word-ws');
    mkdirSync(join(wsDir, '.ia/src'), { recursive: true });
    const record = (word: string): string => `#! ia 1.0\n\n@${word} w1  # a comment\n  meaning\n    says "One."\n`;
    // Each row writes `text` over `old`, whose words are no part of the edit.
    const old = record('decision');
    writeFileSync(join(wsDir, '.ia/src/new.ia'), old + '# before\n');
    type Shape = (file: string, text: string) => Record<string, unknown>;
    const claude =
      (tool: string, input: (text: string) => object): Shape =>
      (file, text) => ({
        hook_event_name: 'PreToolUse',
        cwd: wsDir,
        tool_name: tool,
        tool_input: { file_path: file, ...input(text) },
      });
    const gemini =
      (tool: string, input: (text: string) => object): Shape =>
      (file, text) => ({
        hook_event_name: 'BeforeTool',
        cwd: wsDir,
        tool_name: tool,
        tool_input: { file_path: file, ...input(text) },
      });
    const antigravity =
      (name: string, args: (text: string) => object): Shape =>
      (file, text) => ({ cwd: wsDir, toolCall: { name, args: { TargetFile: file, ...args(text) } } });
    const shapes: readonly (readonly [string, 'Write' | 'Edit' | 'MultiEdit', Shape])[] = [
      ['claude Write', 'Write', claude('Write', (content) => ({ content }))],
      ['claude Edit', 'Edit', claude('Edit', (text) => ({ old_string: old, new_string: text }))],
      [
        'claude MultiEdit',
        'MultiEdit',
        claude('MultiEdit', (text) => ({
          edits: [
            { old_string: '# before', new_string: '# after' },
            { old_string: old, new_string: text },
          ],
        })),
      ],
      ['gemini write_file', 'Write', gemini('write_file', (content) => ({ content }))],
      ['gemini replace', 'Edit', gemini('replace', (text) => ({ old_string: old, new_string: text }))],
      ['antigravity write_to_file', 'Write', antigravity('write_to_file', (text) => ({ CodeContent: text }))],
      [
        'antigravity replace_file_content',
        'Edit',
        antigravity('replace_file_content', (text) => ({ TargetContent: old, ReplacementContent: text })),
      ],
      [
        'antigravity multi_replace_file_content',
        'MultiEdit',
        antigravity('multi_replace_file_content', (text) => ({
          ReplacementChunks: [
            { TargetContent: '# before', ReplacementContent: '# after' },
            { TargetContent: old, ReplacementContent: text },
          ],
        })),
      ],
    ];
    const edits: readonly (readonly [string, string, readonly string[]])[] = [
      ['.ia/src/new.ia', record('task'), ['task']],
      ['.ia/src/new.ia', record('decision'), ['decision']],
      ['.ia/src/new.ia', record('task') + record('decision').slice('#! ia 1.0\n'.length), ['task', 'decision']],
      ['.ia/src/new.ia', '    says "No record header: @decision w1"\n', []],
      // Only native sources declare records.
      ['.ia/src/notes.md', record('decision'), []],
    ];

    for (const [limit, workspace] of limits) {
      const { db, within } = openFixture(
        { '.ia/src/workspace.ia': workspace, '.ia/src/hooks.ia': hooksIa },
        { [mandateSchema]: readFileSync(resolve(repository, mandateSchema), 'utf8') },
      );
      const guardPath = join(temporary, `word-guard-${limit}.mjs`);
      const files = compileStandalonePlugin(db, within, { host: 'gemini' });
      writeFileSync(guardPath, files.find((f) => f.path === 'scripts/guard.mjs')!.bytes);
      const hook = hookDeclaration(
        db.records({ within }).find((n) => n.discriminator === 'hook' && n.name === 'protect-ia-src')!,
      );
      const refused = new Set<string>();
      // Every shape is run under one limit; the others need only one, since the rule reads no shape.
      for (const [shape, tool, event] of limit === 'both' ? shapes : shapes.slice(0, 1)) {
        const rows = await Promise.all(
          edits.map(async ([path, text, words]) => {
            const verdict = evaluateMandateGuard(db, within, { hook, tool, paths: [path], words, fold: pathKey });
            const res = await runBounded(process.execPath, [guardPath], {
              cwd: wsDir,
              input: JSON.stringify(event(join(wsDir, path), text)),
              timeoutMs: 10_000,
            });
            const label = `${limit}/${shape}/${path}/${words.join('+')}`;
            expect(res.status, `${label}: ${res.stderr}`).toBe(0);
            const answer = (res.stdout === '' ? {} : JSON.parse(res.stdout)) as {
              readonly reason?: string;
              readonly hookSpecificOutput?: { readonly permissionDecisionReason?: string };
            };
            if (!verdict.allowed) refused.add(words.join('+'));
            return {
              label,
              actual: answer.reason ?? answer.hookSpecificOutput?.permissionDecisionReason,
              expected: verdict.allowed ? undefined : `${verdict.code}: ${verdict.message}`,
            };
          }),
        );
        for (const { label, actual, expected } of rows) expect(actual, label).toBe(expected);
      }
      expect([...refused].sort(), limit).toEqual(limit === 'none' ? [] : ['decision', 'task+decision']);
    }
  });
});
