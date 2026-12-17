import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The extension host is not installed: `vscode` and the language client are stand-ins that record what the extension
// asks of them. Each test loads the extension afresh, as a window does.
interface Folder {
  readonly index: number;
  readonly name: string;
  readonly uri: { readonly scheme: string; readonly fsPath: string; toString(): string };
}
const host = vi.hoisted(() => ({
  isTrusted: false,
  folders: [] as Folder[],
  granted: [] as (() => void)[],
  changed: [] as ((event: { added: Folder[]; removed: Folder[] }) => void)[],
  clients: [] as { readonly name: string; readonly root: string; started: boolean; stopped: boolean }[],
}));
vi.mock('vscode', () => ({
  workspace: {
    get isTrusted() {
      return host.isTrusted;
    },
    get workspaceFolders() {
      return host.folders;
    },
    onDidGrantWorkspaceTrust: (listener: () => void) => {
      host.granted.push(listener);
      return { dispose: () => undefined };
    },
    onDidChangeWorkspaceFolders: (listener: (event: { added: Folder[]; removed: Folder[] }) => void) => {
      host.changed.push(listener);
      return { dispose: () => undefined };
    },
    createFileSystemWatcher: () => ({ dispose: () => undefined }),
  },
  RelativePattern: class {
    constructor(
      readonly base: unknown,
      readonly pattern: string,
    ) {}
  },
}));
vi.mock('vscode-languageclient/node', () => ({
  TransportKind: { stdio: 0 },
  LanguageClient: class {
    readonly record: (typeof host.clients)[number];
    constructor(_id: string, name: string, _server: unknown, options: { initializationOptions: { root: string } }) {
      this.record = { name, root: options.initializationOptions.root, started: false, stopped: false };
      host.clients.push(this.record);
    }
    async start(): Promise<void> {
      this.record.started = true;
    }
    async stop(): Promise<void> {
      this.record.stopped = true;
    }
  },
}));

const folder = (index: number, name: string, scheme = 'file'): Folder => ({
  index,
  name,
  uri: { scheme, fsPath: `/work/${name}`, toString: () => `${scheme}:///work/${name}` },
});
const context = () => ({ extensionPath: '/extension', subscriptions: [] as { dispose(): unknown }[] });
const started = () => host.clients.filter((client) => client.started).map((client) => client.root);
const load = async () => {
  vi.resetModules();
  return import('../src/extension.js');
};
beforeEach(() => {
  host.isTrusted = false;
  host.folders = [folder(0, 'local'), folder(1, 'remote', 'vscode-vfs')];
  host.granted.length = 0;
  host.changed.length = 0;
  host.clients.length = 0;
});
afterEach(() => {
  vi.resetModules();
});

it('starts no language server in an untrusted workspace, and starts one per local folder once trust is granted', async () => {
  const extension = await load();
  await extension.activate(context() as never);
  expect(host.clients).toEqual([]);
  // A folder added while the workspace is untrusted is not read either.
  for (const listener of host.changed) listener({ added: [folder(2, 'added')], removed: [] });
  await Promise.resolve();
  expect(host.clients).toEqual([]);
  host.isTrusted = true;
  expect(host.granted).toHaveLength(1);
  host.granted[0]!();
  await vi.waitFor(() => expect(started()).toEqual(['/work/local']));
  // Trust once granted lets a folder added later start its own server.
  for (const listener of host.changed) listener({ added: [folder(2, 'added')], removed: [] });
  await vi.waitFor(() => expect(started()).toEqual(['/work/local', '/work/added']));
  await extension.deactivate();
  expect(host.clients.every((client) => client.stopped)).toBe(true);
});
it('starts a language server per local folder at once in a trusted workspace', async () => {
  host.isTrusted = true;
  const extension = await load();
  await extension.activate(context() as never);
  expect(started()).toEqual(['/work/local']);
  await extension.deactivate();
});
