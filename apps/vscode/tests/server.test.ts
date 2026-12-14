import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';
import { URI } from 'vscode-uri';
import { EditorWorkspace } from '@inventarch/runtime/editor';
import type { EditorComposition, EditorView } from '@inventarch/runtime/editor';
import { digestValue } from '@inventarch/runtime/authoring';
import { createScope } from '@tools/testing/resources.js';
import { spawnOwned } from '@tools/testing/subprocess.js';
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
it('initializes beside package links and answers real stdio editor requests', async () => {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-vscode-lsp-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(root, '.ia/src'), {
    recursive: true,
    filter: (path) => !/(?:^|[\\/])(node_modules|dist|\.git)(?:[\\/]|$)/.test(path),
  });
  // Exercise the bundled reader against the colocated pnpm layout that crashed an older installed VSIX.
  const system = resolve(root, '.ia/src/systems/agent-composition-system'),
    dependency = resolve(root, 'dependency');
  mkdirSync(dirname(resolve(system, 'node_modules/@inventarch/agent-system')), { recursive: true });
  mkdirSync(resolve(system, 'dist'), { recursive: true });
  mkdirSync(dependency);
  writeFileSync(resolve(dependency, 'not-source.ia'), 'dependency bytes are not IA source');
  writeFileSync(resolve(system, 'dist/not-source.ia'), 'build output is not IA source');
  symlinkSync(
    dependency,
    resolve(system, 'node_modules/@inventarch/agent-system'),
    globalThis.process.platform === 'win32' ? 'junction' : 'dir',
  );
  const scope = createScope(),
    process = spawnOwned(
      scope,
      'vscode server',
      globalThis.process.execPath,
      [resolve(import.meta.dirname, '../dist/server.cjs')],
      { timeoutMs: 25_000 },
    );
  cleanup.push(() => scope.dispose());
  const connection = createMessageConnection(
    new StreamMessageReader(process.stdout),
    new StreamMessageWriter(process.stdin),
  );
  cleanup.push(() => connection.dispose());
  connection.listen();
  const initialized = await connection.sendRequest<{
    capabilities: { definitionProvider: boolean };
    serverInfo?: { name: string; version: string };
  }>('initialize', {
    processId: null,
    capabilities: {},
    initializationOptions: { protocol: 1, root },
  });
  expect(initialized.capabilities.definitionProvider).toBe(true);
  // The bundled server reports the extension's own manifest version, so a version bump cannot leave it behind.
  const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8')) as {
    version: string;
  };
  expect(initialized.serverInfo).toEqual({ name: 'InventArch', version: manifest.version });
  await connection.sendNotification('initialized', {});
  const view = await connection.sendRequest<EditorView>('ia/editor/v1/request', { protocol: 1, operation: 'view' });
  expect(view.records.length).toBeGreaterThan(100);
  expect(view.records.some((r) => r.name === 'sample-procedure')).toBe(true);
  expect(view.records.some((r) => /\/(node_modules|dist)\//.test(r.source.path))).toBe(false);
  const record = view.records.find((r) => r.name === 'sample-procedure')!,
    uri = URI.file(resolve(root, record.source.path)).toString();
  const result = await connection.sendRequest<readonly { uri: string }[]>('textDocument/typeDefinition', {
    textDocument: { uri },
    position: record.source.range.start,
  });
  expect(result[0]?.uri).toContain('playbook.schema.ia');
  await connection.sendNotification('textDocument/didOpen', {
    textDocument: { uri, languageId: 'inventarch-ia', version: 1, text: '#! ia 1.0\n@pla' },
  });
  const list = await connection.sendRequest<{ isIncomplete: boolean; items: readonly { label: string }[] }>(
    'textDocument/completion',
    { textDocument: { uri }, position: { line: 1, character: 4 } },
  );
  const completions = list.items;
  expect(list.isIncomplete).toBe(true);
  expect(completions.some((c) => c.label === '@playbook')).toBe(true);
  // C04: documentation is not sent with the list; resolve loads it for the selected item under the list's binding.
  expect(
    (initialized.capabilities as { completionProvider?: { resolveProvider?: boolean } }).completionProvider
      ?.resolveProvider,
  ).toBe(true);
  const selected = completions.find((c) => c.label === '@playbook') as { documentation?: unknown; data?: unknown };
  expect(selected.documentation).toBeUndefined();
  expect(selected.data).toBeDefined();
  const resolved = await connection.sendRequest<{ documentation?: { kind: string; value: string } }>(
    'completionItem/resolve',
    selected,
  );
  expect(resolved.documentation?.kind).toBe('markdown');
  expect(resolved.documentation?.value).toContain('Schema `playbook`');
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 },
    contentChanges: [{ text: '#! ia 1.0\n@play' }],
  });
  expect(
    (await connection.sendRequest<{ documentation?: unknown }>('completionItem/resolve', selected)).documentation,
  ).toBeUndefined();
  expect(
    (
      await connection.sendRequest<{ documentation?: unknown }>('completionItem/resolve', {
        ...selected,
        data: { forged: true },
      })
    ).documentation,
  ).toBeUndefined();
  await expect(
    connection.sendRequest('ia/editor/v1/request', {
      protocol: 1,
      operation: 'source',
      action: record.source.action,
      stamp: view.stamp,
    }),
  ).rejects.toThrow('view changed');
  await expect(connection.sendRequest('ia/editor/v1/request', { protocol: 9, operation: 'view' })).rejects.toThrow(
    'protocol',
  );
  await connection.sendRequest('shutdown');
  await connection.sendNotification('exit');
  await new Promise<void>((done) => {
    process.once('exit', () => done());
    setTimeout(done, 1500);
  });
});

it('stays up for a folder whose installation is refused, names it once, and opens it after a restore', async () => {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-vscode-lsp-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  // A portable lock without an active installation is refused before any source is read, like a drifted lock.
  const lock = resolve(root, '.ia/distributions.lock.json');
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '{}');
  const scope = createScope(),
    child = spawnOwned(scope, 'vscode server', process.execPath, [resolve(import.meta.dirname, '../dist/server.cjs')], {
      timeoutMs: 25_000,
    });
  cleanup.push(() => scope.dispose());
  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );
  cleanup.push(() => connection.dispose());
  const shown: { type: number; message: string }[] = [],
    states: string[] = [];
  connection.onNotification('window/showMessage', (params: { type: number; message: string }) => {
    shown.push(params);
  });
  connection.onNotification('ia/editor/v1/status', (params: { state: string }) => {
    states.push(params.state);
  });
  connection.listen();
  const initialized = await connection.sendRequest<{ capabilities: { definitionProvider: boolean } }>('initialize', {
    processId: null,
    capabilities: {},
    initializationOptions: { protocol: 1, root },
  });
  expect(initialized.capabilities.definitionProvider).toBe(true);
  await connection.sendNotification('initialized', {});
  await expect(connection.sendRequest('ia/editor/v1/request', { protocol: 1, operation: 'view' })).rejects.toThrow(
    'Local capture failed',
  );
  // MessageType.Error, naming the folder and the reader's reason.
  expect(shown).toHaveLength(1);
  expect(shown[0]?.type).toBe(1);
  expect(shown[0]?.message).toContain(`IA language cannot read ${root}: `);
  expect(shown[0]?.message).toContain('Portable lock has no active installation');
  // A retry that fails the same way reports the status again but does not repeat the message.
  await expect(connection.sendRequest('ia/editor/v1/request', { protocol: 1, operation: 'rebuild' })).rejects.toThrow(
    'Portable lock has no active installation',
  );
  expect(shown).toHaveLength(1);
  expect(states.at(-1)).toBe('unavailable');
  rmSync(lock);
  const view = await connection.sendRequest<EditorView>('ia/editor/v1/request', { protocol: 1, operation: 'rebuild' });
  expect(view.records.length).toBeGreaterThan(0);
  expect(states.at(-1)).toBe('ready');
  expect(shown).toHaveLength(1);
  await connection.sendRequest('shutdown');
  await connection.sendNotification('exit');
});

it('admits project records through a pinned workspace binding and resolves read-only adopted schemas', async () => {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-vscode-lsp-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const foundation = resolve(root, 'vendor/foundation');
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(foundation, '.ia/src'), {
    recursive: true,
    filter: (path) => !/(?:^|[\\/])(node_modules|dist|\.git)(?:[\\/]|$)/.test(path),
  });
  const captured = new EditorWorkspace(foundation, { adopted: [] });
  const sources = captured.sources
    .filter((s) => !s.path.startsWith('.ia/src/floor/'))
    .map(({ path, text }) => ({ path, text }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  captured.close();
  const revision = digestValue(sources);
  const path = '.ia/src/systems/agent-system/records/local-reader.ia';
  mkdirSync(resolve(root, path, '..'), { recursive: true });
  writeFileSync(
    resolve(root, path),
    '#! ia 1.0\n@agent local-reader\n  meaning\n    says "Review the service corpus."\n    answers "Who helps here?"\n  governance\n    applies []\n',
  );
  writeFileSync(
    resolve(root, '.ia/workspace.json'),
    JSON.stringify({ version: 1, adopted: [{ id: 'foundation', path: 'vendor/foundation', revision }] }),
  );
  const scope = createScope(),
    child = spawnOwned(scope, 'vscode server', process.execPath, [resolve(import.meta.dirname, '../dist/server.cjs')], {
      timeoutMs: 25_000,
    });
  cleanup.push(() => scope.dispose());
  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );
  cleanup.push(() => connection.dispose());
  connection.listen();
  await connection.sendRequest('initialize', {
    processId: null,
    capabilities: {},
    initializationOptions: { protocol: 1, root },
  });
  const view = await connection.sendRequest<EditorView>('ia/editor/v1/request', { protocol: 1, operation: 'view' });
  const author = view.records.find((r) => r.name === 'local-reader')!;
  expect(author.status).toBe('admitted');
  expect(author.source.readOnly).toBe(false);
  const composition = await connection.sendRequest<EditorComposition>('ia/editor/v1/request', {
    protocol: 1,
    operation: 'composition',
    stamp: view.stamp,
  });
  expect(composition.dependencies).toEqual([
    expect.objectContaining({ id: 'foundation', revision, access: 'captured-source' }),
  ]);
  expect(composition.uses.filter((u) => u.occurrence === author.occurrence).map((u) => u.reason)).toEqual([
    'schema',
    'registration',
  ]);
  expect(view.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  const schemas = await connection.sendRequest<readonly { uri: string }[]>('textDocument/typeDefinition', {
    textDocument: { uri: URI.file(resolve(root, path)).toString() },
    position: author.source.range.start,
  });
  expect(schemas[0]?.uri).toContain('inventarch-source:');
  expect(schemas[0]?.uri).toContain('agent.schema.ia');
  expect(
    await connection.sendRequest('ia/editor/v1/request', {
      protocol: 1,
      operation: 'virtualSource',
      path: schemas[0]!.uri,
    }),
  ).toContain('@schema agent');
  writeFileSync(resolve(foundation, sources[0]!.path), sources[0]!.text + '\n# changed dependency\n');
  await expect(connection.sendRequest('ia/editor/v1/request', { protocol: 1, operation: 'rebuild' })).rejects.toThrow(
    'Pinned source revision differs',
  );
  await expect(connection.sendRequest('ia/editor/v1/request', { protocol: 1, operation: 'view' })).rejects.toThrow(
    'Local capture failed',
  );
  await expect(
    connection.sendRequest('ia/editor/v1/request', { protocol: 1, operation: 'composition', stamp: view.stamp }),
  ).rejects.toThrow('Local capture failed');
  writeFileSync(resolve(foundation, sources[0]!.path), sources[0]!.text);
  const restored = await connection.sendRequest<EditorView>('ia/editor/v1/request', {
    protocol: 1,
    operation: 'rebuild',
  });
  expect(restored.records.find((r) => r.name === 'local-reader')?.status).toBe('admitted');
  await connection.sendRequest('shutdown');
  await connection.sendNotification('exit');
});

interface Published {
  readonly uri: string;
  readonly version?: number;
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly range: unknown }[];
}
/** A server for `root`, initialized with `options`, and what it shows, the states it reports and what it publishes. */
async function serve(root: string, options: Record<string, unknown> = {}) {
  const scope = createScope(),
    child = spawnOwned(scope, 'vscode server', process.execPath, [resolve(import.meta.dirname, '../dist/server.cjs')], {
      timeoutMs: 25_000,
    });
  cleanup.push(() => scope.dispose());
  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );
  cleanup.push(() => connection.dispose());
  const shown: { type: number; message: string }[] = [],
    states: string[] = [],
    published: Published[] = [];
  connection.onNotification('window/showMessage', (params: { type: number; message: string }) => {
    shown.push(params);
  });
  connection.onNotification('ia/editor/v1/status', (params: { state: string }) => {
    states.push(params.state);
  });
  connection.onNotification('textDocument/publishDiagnostics', (params: Published) => {
    published.push(params);
  });
  connection.listen();
  const initialized = await connection.sendRequest<{ capabilities: { definitionProvider: boolean } }>('initialize', {
    processId: null,
    capabilities: {},
    initializationOptions: { protocol: 1, root, ...options },
  });
  expect(initialized.capabilities.definitionProvider).toBe(true);
  await connection.sendNotification('initialized', {});
  const request = <T>(operation: string) =>
    connection.sendRequest<T>('ia/editor/v1/request', { protocol: 1, operation });
  return { connection, shown, states, published, request };
}
const corpus = (): string => {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-vscode-lsp-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(root, '.ia/src'), {
    recursive: true,
    filter: (path) => !/(?:^|[\\/])(node_modules|dist|\.git)(?:[\\/]|$)/.test(path),
  });
  return root;
};

it('stays up for a folder past the analysis budget, names the limit once, and opens it once its sources are reduced', async () => {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-vscode-lsp-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  // Seventeen sources of 1 MiB: within what ia validate reads, past the editor's 16 MiB.
  const source = `#! ia 1.0\n#${'#'.repeat(1048576 - 12)}\n`;
  mkdirSync(resolve(root, '.ia/src'), { recursive: true });
  for (let index = 0; index < 17; index++)
    writeFileSync(resolve(root, `.ia/src/m${String(index).padStart(2, '0')}.ia`), source);
  const { connection, shown, states, request } = await serve(root);
  await expect(request('view')).rejects.toThrow('Local capture failed');
  expect(shown).toEqual([
    {
      type: 1,
      message: `IA language cannot read ${root}: IA-DB-SOURCE-UNAVAILABLE: Sources exceed 16777216 bytes in all at .ia/src/m16.ia; reduce the sources, or run ia validate, which reads up to 67108864 bytes`,
    },
  ]);
  expect(states.at(-1)).toBe('unavailable');
  rmSync(resolve(root, '.ia/src/m16.ia'));
  const view = await request<EditorView>('rebuild');
  expect(view.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(states.at(-1)).toBe('ready');
  expect(shown).toHaveLength(1);
  await connection.sendRequest('shutdown');
  await connection.sendNotification('exit');
}, 60_000);

it('stops a run past its time budget with a remedy, waits for a save or rebuild, then publishes the latest version', async () => {
  const root = corpus(),
    path = '.ia/src/systems/governance-system/records/edited.ia',
    uri = URI.file(resolve(root, path)).toString();
  const { connection, shown, states, published, request } = await serve(root, { budgetMs: 0 });
  await expect(request('view')).rejects.toThrow('Local capture failed');
  expect(shown).toEqual([
    {
      type: 1,
      message: `IA language cannot read ${root}: Analysis stopped after 0 ms, its time budget; reduce the sources under .ia/src or run ia validate, then save a file or rebuild the index`,
    },
  ]);
  expect(states.at(-1)).toBe('unavailable');
  // Keystrokes do not start the run again: it would only be stopped again.
  const reported = states.length;
  await connection.sendNotification('textDocument/didOpen', {
    textDocument: { uri, languageId: 'inventarch-ia', version: 1, text: '#! ia 1.0\nfirst\n' },
  });
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 },
    contentChanges: [{ text: '#! ia 1.0\nsecond\n' }],
  });
  await new Promise((done) => setTimeout(done, 400));
  expect(states.slice(reported)).toEqual([]);
  await expect(request('view')).rejects.toThrow('Local capture failed');
  // With its budget back, a rebuild analyzes the latest version and publishes it.
  await connection.sendNotification('workspace/didChangeConfiguration', {
    settings: { inventarch: { budgetMs: 20_000 } },
  });
  const view = await request<EditorView>('rebuild');
  expect(view.records.length).toBeGreaterThan(100);
  expect(states.at(-1)).toBe('ready');
  await vi.waitFor(() => expect(published.some((p) => p.uri === uri)).toBe(true));
  const latest = published.filter((p) => p.uri === uri);
  expect(latest.map((p) => p.version)).toEqual([2]);
  expect(latest[0]!.diagnostics.map((d) => [d.code, d.message])).toEqual([
    [
      'IA-LANG-TOPLEVEL-UNEXPECTED',
      `${path}:2: expected a header '@<discriminator> <name>' at depth 0; found 'second'`,
    ],
  ]);
  expect(shown).toHaveLength(1);
  await connection.sendRequest('shutdown');
  await connection.sendNotification('exit');
}, 60_000);

it('publishes nothing of a run an edit superseded while it ran, and publishes the latest version', async () => {
  const root = corpus(),
    path = '.ia/src/systems/governance-system/records/edited.ia',
    uri = URI.file(resolve(root, path)).toString();
  const { connection, states, published, request } = await serve(root);
  await vi.waitFor(() => expect(states).toContain('ready'));
  await connection.sendNotification('textDocument/didOpen', {
    textDocument: { uri, languageId: 'inventarch-ia', version: 1, text: '#! ia 1.0\nfirst\n' },
  });
  // The rebuild runs on version 1; version 2 arrives while it runs.
  const rebuilt = request<EditorView>('rebuild');
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 },
    contentChanges: [{ text: '#! ia 1.0\nsecond\n' }],
  });
  await rebuilt;
  await vi.waitFor(() => expect(published.some((p) => p.uri === uri && p.version === 2)).toBe(true));
  const edited = published.filter((p) => p.uri === uri);
  expect(edited.map((p) => p.version)).toEqual([2]);
  expect(edited[0]!.diagnostics.map((d) => d.message)).toEqual([
    `${path}:2: expected a header '@<discriminator> <name>' at depth 0; found 'second'`,
  ]);
  // A run whose diagnostics are still to be published when the server shuts down publishes nothing.
  const before = published.length,
    last = request<EditorView>('rebuild');
  await connection.sendRequest('shutdown');
  await last;
  await new Promise((done) => setTimeout(done, 200));
  expect(published.slice(before)).toEqual([]);
  await connection.sendNotification('exit');
}, 60_000);

it('publishes the findings of a file below the bounds as they are', async () => {
  const root = corpus(),
    path = '.ia/src/systems/governance-system/records/broken.ia',
    uri = URI.file(resolve(root, path)).toString();
  writeFileSync(resolve(root, path), '#! ia 1.0\nx\ny\n@law z\n  - w\n');
  const { connection, published, request } = await serve(root);
  await vi.waitFor(() => expect(published.some((p) => p.uri === uri)).toBe(true));
  // The first capture is analyzed once: with no document open, it is not updated again.
  expect((await request<EditorView>('view')).stamp.generation).toBe(0);
  expect(published.filter((p) => p.uri === uri)).toEqual([
    {
      uri,
      diagnostics: [
        {
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
          severity: 1,
          code: 'IA-LANG-TOPLEVEL-UNEXPECTED',
          source: 'IA language',
          message: `${path}:2: expected a header '@<discriminator> <name>' at depth 0; found 'x'`,
        },
        {
          range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } },
          severity: 1,
          code: 'IA-LANG-TOPLEVEL-UNEXPECTED',
          source: 'IA language',
          message: `${path}:3: expected a header '@<discriminator> <name>' at depth 0; found 'y'`,
        },
        {
          range: { start: { line: 4, character: 0 }, end: { line: 4, character: 5 } },
          severity: 1,
          code: 'IA-LANG-LIST-MALFORMED',
          source: 'IA language',
          message: `${path}:5: an item needs a field or a section above it`,
        },
      ],
    },
  ]);
  await connection.sendRequest('shutdown');
  await connection.sendNotification('exit');
}, 60_000);
