import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { evaluate } from '@inventarch/compliance';
import { URI } from 'vscode-uri';

// The language server's runs, driven in process: the connection and the open documents are stand-ins that record what
// the server sends, timers and immediates are fake so a test decides when a deferred publication runs, and the clock a
// run's time budget reads is the test's. The analysis itself is real. Each test loads the server afresh.
const lsp = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  sent: [] as { readonly method: string; readonly params: Record<string, unknown> }[],
  documents: new Map<string, { readonly uri: string; readonly version: number; getText(): string }>(),
  changed: [] as ((event: unknown) => void)[],
  saved: [] as ((event: unknown) => void)[],
}));
vi.mock('vscode-languageserver/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vscode-languageserver/node')>();
  const on =
    (name: string) =>
    (...args: unknown[]) => {
      const handler = args.at(-1) as (...args: unknown[]) => unknown;
      lsp.handlers.set(typeof args[0] === 'string' && args.length > 1 ? (args[0] as string) : name, handler);
      return { dispose: () => undefined };
    };
  const record = (method: string, params: unknown) => {
    lsp.sent.push({ method, params: params as Record<string, unknown> });
    return Promise.resolve();
  };
  const connection = new Proxy(
    {},
    {
      get(_, name: string) {
        if (name === 'languages')
          return { semanticTokens: { on: on('semanticTokens') }, inlayHint: { on: on('inlayHint') } };
        if (name === 'sendDiagnostics') return (params: unknown) => record('textDocument/publishDiagnostics', params);
        if (name === 'sendNotification')
          return (type: string | { method: string }, params: unknown) =>
            record(typeof type === 'string' ? type : type.method, params);
        if (name === 'listen') return () => undefined;
        if (name.startsWith('on')) return on(name);
        return undefined;
      },
    },
  );
  return {
    ...actual,
    createConnection: () => connection,
    TextDocuments: class {
      all() {
        return [...lsp.documents.values()];
      }
      get(uri: string) {
        return lsp.documents.get(uri);
      }
      onDidChangeContent(handler: (event: unknown) => void) {
        lsp.changed.push(handler);
      }
      onDidSave(handler: (event: unknown) => void) {
        lsp.saved.push(handler);
      }
      onDidClose() {
        return undefined;
      }
      listen() {
        return undefined;
      }
    },
  };
});
// Spied, unchanged unless a test says otherwise, so a test can make time pass while a run evaluates its root view.
vi.mock('@inventarch/compliance', { spy: true });

let clock = 0;
const roots: string[] = [];
beforeEach(() => {
  lsp.handlers.clear();
  lsp.sent.length = 0;
  lsp.documents.clear();
  lsp.changed.length = 0;
  lsp.saved.length = 0;
  clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const corpus = (): string => {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-vscode-runs-'));
  roots.push(root);
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(root, '.ia/src'), {
    recursive: true,
    filter: (path) => !/(?:^|[\\/])(node_modules|dist|\.git)(?:[\\/]|$)/.test(path),
  });
  return root;
};
const PATH = '.ia/src/systems/governance-system/records/edited.ia';
/** The server for `root`, initialized and through its first capture and its publication. */
async function serve(root: string, options: Record<string, unknown> = {}) {
  vi.resetModules();
  await import('../src/server.js');
  const handler = (name: string) => lsp.handlers.get(name)!;
  handler('onInitialize')({ initializationOptions: { protocol: 1, root, debounce: 10, ...options } });
  handler('onInitialized')();
  await vi.runAllTimersAsync();
  const uri = URI.file(resolve(root, PATH)).toString();
  return {
    uri,
    /** The document at `version` holding `text`, opened or edited, as the client tells the server. */
    edit(version: number, text: string) {
      lsp.documents.set(uri, { uri, version, getText: () => text });
      for (const listener of lsp.changed) listener({ document: lsp.documents.get(uri) });
    },
    close(uriToClose = uri) {
      lsp.documents.delete(uriToClose);
    },
    save() {
      for (const listener of lsp.saved) listener({ document: lsp.documents.get(uri) });
    },
    /** A request that reads the workspace, which runs any pending analysis first. */
    view: () => handler('ia/editor/v1/request')({ protocol: 1, operation: 'view' }),
    states: () => lsp.sent.filter((s) => s.method === 'ia/editor/v1/status').map((s) => s.params['state'] as string),
    published: () =>
      lsp.sent
        .filter((s) => s.method === 'textDocument/publishDiagnostics' && s.params['uri'] === uri)
        .map((s) => ({
          version: s.params['version'],
          messages: (s.params['diagnostics'] as { message: string }[]).map((d) => d.message),
        })),
  };
}
const stray = (word: string) => `${PATH}:2: expected a header '@<discriminator> <name>' at depth 0; found '${word}'`;

it('publishes no run an edit superseded, though a request ran the next run before the deferred publication', async () => {
  const server = await serve(corpus());
  server.edit(1, '#! ia 1.0\nfirst\n');
  // A request runs the analysis of version 1 at once; its publication waits two turns of the event loop.
  server.view();
  // Version 2 arrives, and another request runs its analysis, both before that publication runs.
  server.edit(2, '#! ia 1.0\nsecond\n');
  server.view();
  await vi.runAllTimersAsync();
  // Only the latest run publishes, tagged with the version it analyzed.
  expect(server.published()).toEqual([{ version: 2, messages: [stray('second')] }]);
});

it('recovers cleanly after a failed refresh when an open document is closed and reopened at version 1', async () => {
  const root = corpus(),
    server = await serve(root),
    large = resolve(root, '.ia/src/systems/governance-system/records/large.ia'),
    watched = () => lsp.handlers.get('onDidChangeWatchedFiles')!({ changes: [] });
  server.edit(5, '#! ia 1.0\nfirst\n');
  await vi.runAllTimersAsync();
  expect(server.published()).toEqual([{ version: 5, messages: [stray('first')] }]);
  writeFileSync(large, `#! ia 1.0\n#${'#'.repeat(1048576)}\n`);
  watched();
  await vi.runAllTimersAsync();
  expect(server.states().at(-1)).toBe('unavailable');
  // Close the document and reopen it at version 1, then remove the oversized file.
  server.close();
  server.edit(1, '#! ia 1.0\nsecond\n');
  rmSync(large);
  const mark = server.states().length;
  watched();
  await vi.runAllTimersAsync();
  expect(server.states().slice(mark)).toEqual(['checking', 'ready']);
  expect(server.published().at(-1)).toEqual({ version: 1, messages: [stray('second')] });
});

it('reports the total diagnostic count in status even when findings are bounded for display', async () => {
  const root = corpus(),
    many = resolve(root, '.ia/src/systems/governance-system/records/many.ia'),
    law = (i: number) => `@law many-${i}\n  meaning\n    says "x"\n  governance\n    severity blocking\n`;
  writeFileSync(many, `#! ia 1.0\n${Array.from({ length: 1200 }, (_, i) => law(i)).join('')}`);
  await serve(root);
  const ready = lsp.sent.filter((s) => s.method === 'ia/editor/v1/status' && s.params['state'] === 'ready').at(-1);
  expect(ready?.params['diagnostics']).toBeGreaterThanOrEqual(1200);
}, 60_000);

it('publishes nothing of a run an edit superseded before its publication, and runs the edit at once', async () => {
  // A debounce longer than the test, so only the publication's own turn can run the edit's analysis.
  const server = await serve(corpus(), { debounce: 3_600_000 });
  server.edit(1, '#! ia 1.0\nfirst\n');
  server.view();
  // Version 2 arrives before the publication of version 1, which then runs version 2's analysis instead.
  server.edit(2, '#! ia 1.0\nsecond\n');
  // The two turns of version 1's publication, then the two of version 2's, one immediate at a time.
  for (let turn = 0; turn < 4; turn++) await vi.advanceTimersToNextTimerAsync();
  expect(server.published()).toEqual([{ version: 2, messages: [stray('second')] }]);
});

it('recovers cleanly after a failed refresh when an open document is closed and reopened at version 1', async () => {
  const root = corpus(),
    server = await serve(root),
    large = resolve(root, '.ia/src/systems/governance-system/records/large.ia'),
    watched = () => lsp.handlers.get('onDidChangeWatchedFiles')!({ changes: [] });
  server.edit(5, '#! ia 1.0\nfirst\n');
  await vi.runAllTimersAsync();
  expect(server.published()).toEqual([{ version: 5, messages: [stray('first')] }]);
  writeFileSync(large, `#! ia 1.0\n#${'#'.repeat(1048576)}\n`);
  watched();
  await vi.runAllTimersAsync();
  expect(server.states().at(-1)).toBe('unavailable');
  // Close the document and reopen it at version 1, then remove the oversized file.
  server.close();
  server.edit(1, '#! ia 1.0\nsecond\n');
  rmSync(large);
  const mark = server.states().length;
  watched();
  await vi.runAllTimersAsync();
  expect(server.states().slice(mark)).toEqual(['checking', 'ready']);
  expect(server.published().at(-1)).toEqual({ version: 1, messages: [stray('second')] });
});

it('reports the total diagnostic count in status even when findings are bounded for display', async () => {
  const root = corpus(),
    many = resolve(root, '.ia/src/systems/governance-system/records/many.ia'),
    law = (i: number) => `@law many-${i}\n  meaning\n    says "x"\n  governance\n    severity blocking\n`;
  writeFileSync(many, `#! ia 1.0\n${Array.from({ length: 1200 }, (_, i) => law(i)).join('')}`);
  await serve(root);
  const ready = lsp.sent.filter((s) => s.method === 'ia/editor/v1/status' && s.params['state'] === 'ready').at(-1);
  expect(ready?.params['diagnostics']).toBeGreaterThanOrEqual(1200);
}, 60_000);

it('publishes nothing of a superseded run once the run after it fails, so no problem it found reappears', async () => {
  const server = await serve(corpus());
  server.edit(1, '#! ia 1.0\nfirst\n');
  server.view();
  // Version 2 is past the per-file limit: its run fails, and clears the folder's problems.
  server.edit(2, `#! ia 1.0\n#${'#'.repeat(1048576)}\n`);
  expect(() => server.view()).toThrow('Editor overlay exceeds 1048576 bytes');
  await vi.runAllTimersAsync();
  expect(server.published()).toEqual([]);
  expect(server.states().at(-1)).toBe('unavailable');
});

it('keeps reading the disk after a refresh from it fails, so an edit reports nothing ready until the file is repaired', async () => {
  const root = corpus(),
    server = await serve(root),
    large = resolve(root, '.ia/src/systems/governance-system/records/large.ia'),
    watched = () => lsp.handlers.get('onDidChangeWatchedFiles')!({ changes: [] });
  server.edit(1, '#! ia 1.0\nfirst\n');
  await vi.runAllTimersAsync();
  expect(server.published()).toEqual([{ version: 1, messages: [stray('first')] }]);
  // A source on disk grows past the per-file limit: the refresh a watched-file change asks for is refused.
  writeFileSync(large, `#! ia 1.0\n#${'#'.repeat(1048576)}\n`);
  const grown = server.states().length;
  watched();
  await vi.runAllTimersAsync();
  expect(server.states().slice(grown)).toEqual(['checking', 'unavailable']);
  // An edit with the file still past the limit reads the disk again: still nothing ready, and nothing published.
  const edited = server.states().length;
  server.edit(2, '#! ia 1.0\nsecond\n');
  await vi.runAllTimersAsync();
  expect(server.states().slice(edited)).toEqual(['checking', 'unavailable']);
  expect(server.published()).toEqual([
    { version: 1, messages: [stray('first')] },
    { version: undefined, messages: [] },
  ]);
  // Once the file is repaired, the next change brings the folder back with the latest version.
  rmSync(large);
  const repaired = server.states().length;
  watched();
  await vi.runAllTimersAsync();
  expect(server.states().slice(repaired)).toEqual(['checking', 'ready']);
  expect(server.published().at(-1)).toEqual({ version: 2, messages: [stray('second')] });
});

it('publishes for an open document only what its open text holds, though the disk changed under it', async () => {
  const root = corpus(),
    file = resolve(root, PATH),
    first = '#! ia 1.0\nfirst\n',
    second = '#! ia 1.0\nsecond\n',
    watched = () => lsp.handlers.get('onDidChangeWatchedFiles')!({ changes: [] });
  writeFileSync(file, first);
  const server = await serve(root),
    since = (mark: number) => server.published().slice(mark);
  // Opened as the disk holds it: its findings are published, tagged with the version open.
  let mark = server.published().length;
  server.edit(1, first);
  await vi.runAllTimersAsync();
  expect(since(mark)).toEqual([{ version: 1, messages: [stray('first')] }]);
  // Another program rewrites the file, and the watched-file change is read before the editor reloads it: version 1
  // still holds the first text, so what is published for it is that text's.
  mark = server.published().length;
  writeFileSync(file, second);
  watched();
  await vi.runAllTimersAsync();
  expect(since(mark)).toEqual([{ version: 1, messages: [stray('first')] }]);
  // Once the editor reloads it, as version 2, the findings follow the text it holds.
  mark = server.published().length;
  server.edit(2, second);
  await vi.runAllTimersAsync();
  expect(since(mark)).toEqual([{ version: 2, messages: [stray('second')] }]);
  // A save, the disk holding what is open, evaluates the workspace no more often than an edit's run does.
  vi.mocked(evaluate).mockClear();
  server.edit(3, second);
  await vi.runAllTimersAsync();
  const edited = vi.mocked(evaluate).mock.calls.length;
  vi.mocked(evaluate).mockClear();
  server.save();
  await vi.runAllTimersAsync();
  expect(edited).toBeGreaterThan(0);
  expect(vi.mocked(evaluate).mock.calls.length).toBe(edited);
});

it('reports no run ready whose time budget passes while its findings are prepared, and runs it again on a save', async () => {
  const server = await serve(corpus(), { budgetMs: 1000 });
  // The server's own module: time passes while the run's findings are bounded, after the database's last check.
  const { EditorWorkspace } = await import('@inventarch/runtime/editor'),
    diagnostics = EditorWorkspace.prototype.diagnostics;
  vi.spyOn(EditorWorkspace.prototype, 'diagnostics').mockImplementationOnce(function (
    this: InstanceType<typeof EditorWorkspace>,
    ...args: Parameters<typeof diagnostics>
  ) {
    clock += 5000;
    return diagnostics.apply(this, args);
  });
  const before = server.states().length;
  server.edit(1, '#! ia 1.0\nfirst\n');
  await vi.runAllTimersAsync();
  expect(server.states().slice(before)).toEqual(['checking', 'unavailable']);
  expect(server.published()).toEqual([]);
  // A save runs it again; with time enough, it is ready and publishes the version it read.
  const stopped = server.states().length;
  server.save();
  await vi.runAllTimersAsync();
  expect(server.states().slice(stopped)).toEqual(['checking', 'ready']);
  expect(server.published()).toEqual([{ version: 1, messages: [stray('first')] }]);
});

it('stops a run whose time budget passes while it evaluates, keeps nothing of it, and runs again on a save', async () => {
  const server = await serve(corpus(), { budgetMs: 1000 });
  const before = server.states().length;
  server.edit(1, '#! ia 1.0\nfirst\n');
  const actual = await vi.importActual<typeof import('@inventarch/compliance')>('@inventarch/compliance');
  vi.mocked(evaluate).mockImplementationOnce((...args) => {
    clock += 5000;
    return actual.evaluate(...args);
  });
  await vi.runAllTimersAsync();
  // Stopped after its last step, the run is not reported ready and publishes nothing.
  expect(server.states().slice(before)).toEqual(['checking', 'unavailable']);
  expect(server.published()).toEqual([]);
  expect(lsp.sent.filter((s) => s.method === 'window/showMessage').map((s) => s.params['message'] as string)).toEqual([
    expect.stringContaining('Analysis stopped after 1000 ms, its time budget;'),
  ]);
  // A keystroke does not start it again; a save does, and with time enough it publishes the latest version.
  const stopped = server.states().length;
  server.edit(2, '#! ia 1.0\nsecond\n');
  await vi.runAllTimersAsync();
  expect(server.states().slice(stopped)).toEqual([]);
  server.save();
  await vi.runAllTimersAsync();
  expect(server.states().slice(stopped)).toEqual(['checking', 'ready']);
  expect(server.published()).toEqual([{ version: 2, messages: [stray('second')] }]);
});

it('recovers cleanly after a failed refresh when an open document is closed and reopened at version 1', async () => {
  const root = corpus(),
    server = await serve(root),
    large = resolve(root, '.ia/src/systems/governance-system/records/large.ia'),
    watched = () => lsp.handlers.get('onDidChangeWatchedFiles')!({ changes: [] });
  server.edit(5, '#! ia 1.0\nfirst\n');
  await vi.runAllTimersAsync();
  expect(server.published()).toEqual([{ version: 5, messages: [stray('first')] }]);
  writeFileSync(large, `#! ia 1.0\n#${'#'.repeat(1048576)}\n`);
  watched();
  await vi.runAllTimersAsync();
  expect(server.states().at(-1)).toBe('unavailable');
  // Close the document and reopen it at version 1, then remove the oversized file.
  server.close();
  server.edit(1, '#! ia 1.0\nsecond\n');
  rmSync(large);
  const mark = server.states().length;
  watched();
  await vi.runAllTimersAsync();
  expect(server.states().slice(mark)).toEqual(['checking', 'ready']);
  expect(server.published().at(-1)).toEqual({ version: 1, messages: [stray('second')] });
});

it('reports the total diagnostic count in status even when findings are bounded for display', async () => {
  const root = corpus(),
    many = resolve(root, '.ia/src/systems/governance-system/records/many.ia'),
    law = (i: number) => `@law many-${i}\n  meaning\n    says "x"\n  governance\n    severity blocking\n`;
  writeFileSync(many, `#! ia 1.0\n${Array.from({ length: 1200 }, (_, i) => law(i)).join('')}`);
  await serve(root);
  const ready = lsp.sent.filter((s) => s.method === 'ia/editor/v1/status' && s.params['state'] === 'ready').at(-1);
  expect(ready?.params['diagnostics']).toBeGreaterThanOrEqual(1200);
}, 60_000);
