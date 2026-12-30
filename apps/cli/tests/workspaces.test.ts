/**
 * `ia workspaces list | add | find | remove` (consumer CLI contract §2.16), in process. Every run points IA_HOME at a
 * scratch home, so no test reads or writes the real tracked list.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { resolve, sep } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { stringWidth } from '../src/console/width.js';
import { TRACKED_FILE } from '../src/tracked.js';
import { TRACKED_LOCK_FILE } from '../src/tracked-lock.js';
import { listSummary, stacked, table } from '../src/workspaces.js';
import { cleanup, run, scratch } from './workspace-fixture.js';

afterAll(cleanup);

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** An inert path as a suggested command prints it: with forward slashes on Windows (apps/cli/SPEC.md). */
const spelled = (path: string): string => (process.platform === 'win32' ? path.replaceAll('\\', '/') : path);
/** The quoted `ia …` commands a text suggests. */
const commands = (text: string): readonly string[] => [...flat(text).matchAll(/"(ia [^"]*)"/g)].map((m) => m[1]!);
const home = (): { readonly home: string; readonly env: { readonly IA_HOME: string } } => {
  const at = resolve(scratch('workspaces-home'), '.ia');
  return { home: at, env: { IA_HOME: at } };
};
function workspaceAt(root: string, name?: string): string {
  mkdirSync(resolve(root, '.ia/src'), { recursive: true });
  if (name !== undefined) writeFileSync(resolve(root, '.ia/src/workspace.ia'), `@workspace ${name}\n`);
  return root;
}
const rows = (at: string): readonly { readonly id: string }[] =>
  existsSync(resolve(at, TRACKED_FILE)) ? JSON.parse(readFileSync(resolve(at, TRACKED_FILE), 'utf8')).workspaces : [];

it('list on an empty home prints the empty hint and exits 0', async () => {
  const { env } = home();
  const result = await run(['workspaces', 'list'], { env });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(flat(result.stdout)).toContain(
    'No workspaces tracked. Add one with: ia workspaces add <directory>, or find them with: ia workspaces find <folder>',
  );
  expect(JSON.parse((await run(['workspaces', 'list', '--json'], { env })).stdout)).toEqual({
    version: 1,
    workspaces: [],
  });
});

it('add then list shows the row', async () => {
  const { env } = home(),
    root = workspaceAt(resolve(scratch('workspaces'), 'repo'), 'demo');
  const added = await run(['workspaces', 'add', root], { env });
  expect(added.exitCode, added.stderr).toBe(0);
  expect(flat(added.stdout)).toContain(`Tracked demo at ${realpathSync(root)}`);
  const listed = await run(['workspaces', 'list'], { env });
  expect(listed.exitCode).toBe(0);
  // A root longer than its column is shortened in the middle, keeping the folder name; --json carries it whole.
  const real = realpathSync(root);
  const row = listed.stdout.split('\n').find((text) => text.includes('demo'))!;
  expect(row).toMatch(/^ {2}demo {2}✔ present {2}/);
  expect(row.endsWith(real) || (row.includes('…') && row.endsWith(`${sep}repo`))).toBe(true);
  expect(JSON.parse((await run(['workspaces', 'list', '--json'], { env })).stdout).workspaces).toEqual([
    { id: 'demo', root: real, label: null, added: expect.any(String), state: 'present' },
  ]);
  expect(flat(listed.stdout)).toContain('1 tracked: 1 present, 0 missing.');
  for (const line of (await run(['workspaces', 'list'], { env })).stdout.split('\n'))
    expect(line.length, line).toBeLessThanOrEqual(80);
  // A root that is gone stays, shown as missing.
  rmSync(root, { recursive: true });
  const missing = await run(['workspaces', 'list', '--ascii'], { env });
  expect(missing.stdout).toMatch(/\[warn\] missing/);
  expect(flat(missing.stdout)).toContain('1 tracked: 0 present, 1 missing.');
});

it('add --json prints one JSON value', async () => {
  const { env } = home(),
    root = workspaceAt(resolve(scratch('workspaces'), 'repo'), 'demo');
  const result = await run(['workspaces', 'add', root, '--label', 'Demo', '--json'], { env });
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.stdout.trim().split('\n')).toHaveLength(1);
  expect(JSON.parse(result.stdout)).toEqual({
    version: 1,
    status: 'added',
    workspace: { id: 'demo', root: realpathSync(root), label: 'Demo', added: expect.any(String), state: 'present' },
  });
  const again = JSON.parse((await run(['workspaces', 'add', root, '--json'], { env })).stdout);
  expect(again.status).toBe('already');
});

it('add from inside a workspace without a directory tracks that workspace', async () => {
  const { home: at, env } = home(),
    root = workspaceAt(resolve(scratch('workspaces'), 'repo'), 'demo');
  const result = await run(['workspaces', 'add', '--json'], { env, cwd: resolve(root, '.ia/src') });
  expect(result.exitCode, result.stdout).toBe(0);
  expect(JSON.parse(result.stdout).workspace.root).toBe(realpathSync(root));
  expect(rows(at)).toHaveLength(1);
});

it('find previews without writing; --apply --yes tracks the untracked ones', async () => {
  const { home: at, env } = home(),
    folder = scratch('workspaces-find'),
    first = workspaceAt(resolve(folder, 'a'), 'first'),
    second = workspaceAt(resolve(folder, 'b/c'), 'second');
  expect((await run(['workspaces', 'add', first], { env })).exitCode).toBe(0);
  const preview = await run(['workspaces', 'find', folder, '--json'], { env });
  expect(preview.exitCode, preview.stdout).toBe(0);
  expect(JSON.parse(preview.stdout)).toEqual({
    version: 1,
    folder: realpathSync(folder),
    found: [
      { root: realpathSync(first), tracked: true, id: 'first' },
      { root: realpathSync(second), tracked: false, id: 'second' },
    ],
    applied: false,
    added: [],
  });
  expect(rows(at)).toHaveLength(1);
  const human = await run(['workspaces', 'find', folder], { env });
  expect(flat(human.stdout)).toContain(`ia workspaces find ${spelled(realpathSync(folder))} --apply`);
  expect(rows(at)).toHaveLength(1);
  // Depth 1 does not reach b/c.
  expect(
    JSON.parse((await run(['workspaces', 'find', folder, '--depth', '1', '--json'], { env })).stdout).found,
  ).toHaveLength(1);
  const applied = await run(['workspaces', 'find', folder, '--apply', '--yes', '--json'], { env });
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(JSON.parse(applied.stdout)).toMatchObject({ applied: true, added: ['second'] });
  expect(rows(at).map((row) => row.id)).toEqual(['first', 'second']);
  // On a terminal --apply asks first, and a declined question writes nothing.
  const other = workspaceAt(resolve(folder, 'd'), 'third'),
    prompts: string[] = [];
  const declined = await run(['workspaces', 'find', folder, '--apply'], {
    env,
    interactive: true,
    answers: ['n'],
    prompts,
  });
  expect(declined.exitCode).toBe(0);
  expect(prompts.join('')).toContain(realpathSync(other));
  expect(rows(at)).toHaveLength(2);
});

it('find flags two found workspaces that would take one id, and --apply refuses them before it asks', async () => {
  const { home: at, env } = home(),
    folder = scratch('workspaces-find'),
    first = realpathSync(workspaceAt(resolve(folder, 'one'), 'app')),
    second = realpathSync(workspaceAt(resolve(folder, 'two'), 'app'));
  const preview = await run(['workspaces', 'find', folder, '--ascii'], { env, columns: 200 });
  expect(preview.exitCode, preview.stdout).toBe(0);
  const clashing = preview.stdout.split('\n').filter((text) => / {2}app {2}/.test(text));
  expect(clashing).toHaveLength(2);
  for (const text of clashing) expect(text).toMatch(/\[warn\] clash/);
  expect(flat(preview.stdout)).toContain(`Two found workspaces would both take the id app: ${first} and ${second}.`);
  expect(flat(preview.stdout)).toContain(`ia workspaces add ${spelled(second)} --id`);
  for (const apply of [
    { argv: ['--apply', '--yes', '--json'], interactive: false },
    { argv: ['--apply'], interactive: true },
  ]) {
    const prompts: string[] = [];
    const refused = await run(['workspaces', 'find', folder, ...apply.argv], {
      env,
      interactive: apply.interactive,
      answers: ['y'],
      prompts,
    });
    expect(refused.exitCode, refused.stdout).toBe(3);
    const text = apply.interactive
      ? flat(refused.stdout + refused.stderr)
      : (({ code, message }) => `${code} ${message}`)(JSON.parse(refused.stdout) as { code: string; message: string });
    expect(text).toContain('IA-CLI-TRACKED-ID');
    expect(text).toContain(`Two found workspaces would both take the id app: ${first} and ${second}`);
    expect(text).not.toContain('already tracked');
    expect(prompts).toEqual([]);
    expect(rows(at)).toEqual([]);
  }
});

/*
 * Suggested commands never print a root a shell would act on (apps/cli/SPEC.md): such a root's remedy is `.`, run from
 * that workspace's directory, and the path stays in the message as data only.
 */
it.each(['$(printf PWNED)', '`printf PWNED`', 'bang!', '%cd%'])(
  'a clash remedy for a root holding %s names "." and the directory to run it from',
  async (name) => {
    const { home: at, env } = home(),
      folder = scratch('workspaces-find'),
      first = realpathSync(workspaceAt(resolve(folder, 'a', 'repo'), 'app')),
      second = realpathSync(workspaceAt(resolve(folder, `b${name}`, 'repo'), 'app'));
    const preview = await run(['workspaces', 'find', folder], { env });
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(flat(preview.stdout)).toContain(
      `From the second workspace's directory, run "ia workspaces add . --id repo" to track it under another id;`,
    );
    for (const command of commands(preview.stdout)) expect(command).not.toContain(name);
    // --apply refuses with the same remedy; the root stays in the message only.
    const refused = JSON.parse(
      (await run(['workspaces', 'find', folder, '--apply', '--yes', '--json'], { env })).stdout,
    );
    expect(refused.code).toBe('IA-CLI-TRACKED-ID');
    expect(refused.message).toContain(second);
    expect(refused.next).toContain('"ia workspaces add . --id repo"');
    expect(refused.next).not.toContain(name);
    // A plain add of the root, its id already tracked, is told the same.
    expect((await run(['workspaces', 'add', first], { env })).exitCode).toBe(0);
    const added = JSON.parse((await run(['workspaces', 'add', second, '--json'], { env })).stdout);
    expect(added.code).toBe('IA-CLI-TRACKED-ID');
    expect(added.next).toContain('"ia workspaces add . --id repo"');
    expect(added.next).not.toContain(name);
    // Run from that directory, the remedy tracks it.
    const remedy = await run(['workspaces', 'add', '.', '--id', 'repo'], { env, cwd: second });
    expect(remedy.exitCode, remedy.stdout).toBe(0);
    expect(rows(at).map((row) => row.id)).toEqual(['app', 'repo']);
  },
);

it.each(['$(touch PWNED)', '`touch PWNED`', 'semi;colon'])(
  'add and find never print a folder holding %s in a suggested command',
  async (name) => {
    const { env } = home(),
      folder = resolve(scratch('workspaces-find'), `b${name}`),
      plain = resolve(folder, 'plain');
    mkdirSync(plain, { recursive: true });
    workspaceAt(resolve(folder, 'repo'), 'repo');
    // add on a folder that is not a workspace names `ia init .`, run from that folder.
    const refused = JSON.parse((await run(['workspaces', 'add', plain, '--json'], { env })).stdout);
    expect(refused.code).toBe('IA-DB-ROOT-INVALID');
    expect(refused.next).toBe(
      'From that directory, run "ia init ." to see what a new workspace there would contain; its path is omitted because it contains shell syntax.',
    );
    // find's preview names `ia workspaces find . --apply`, run from the folder it walked.
    const preview = await run(['workspaces', 'find', folder], { env });
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(flat(preview.stdout)).toContain(
      'From that folder, run "ia workspaces find . --apply" to track them; its path is omitted because it contains shell syntax.',
    );
    for (const command of [...commands(preview.stdout), ...commands(refused.next)]) expect(command).not.toContain(name);
  },
);

it('remove by id', async () => {
  const { home: at, env } = home(),
    root = workspaceAt(resolve(scratch('workspaces'), 'repo'), 'demo');
  await run(['workspaces', 'add', root], { env });
  const removed = await run(['workspaces', 'remove', 'demo', '--json'], { env });
  expect(removed.exitCode, removed.stdout).toBe(0);
  expect(JSON.parse(removed.stdout)).toEqual({
    version: 1,
    removed: { id: 'demo', root: realpathSync(root), label: null, added: expect.any(String) },
  });
  expect(rows(at)).toEqual([]);
  expect(existsSync(root)).toBe(true);
  const unknown = await run(['workspaces', 'remove', 'demo', '--json'], { env });
  expect(unknown.exitCode).toBe(3);
  expect(JSON.parse(unknown.stdout).code).toBe('IA-CLI-TRACKED-UNKNOWN');
});

it('an unknown action is a usage error with exit 2', async () => {
  const { env } = home();
  const result = await run(['workspaces', 'frobnicate'], { env });
  expect(result.exitCode).toBe(2);
  expect(flat(result.stderr)).toContain(
    'Workspaces action must be list, add, find, remove, registered, register or unregister',
  );
  for (const argv of [
    ['workspaces', 'list', 'extra'],
    ['workspaces', 'registered', 'extra'],
    ['workspaces', 'find'],
    ['workspaces', 'remove'],
    ['workspaces', 'unregister'],
    ['workspaces', 'list', '--id', 'x'],
    ['workspaces', 'registered', '--id', 'x'],
    ['workspaces', 'add', '--depth', '2'],
    ['workspaces', 'register', '--depth', '2'],
  ])
    expect((await run(argv, { env })).exitCode, argv.join(' ')).toBe(2);
});

it('--root is refused', async () => {
  const { env } = home();
  const result = await run(['workspaces', 'list', '--root', scratch('workspaces')], { env });
  expect(result.exitCode).toBe(2);
  expect(flat(result.stderr)).toContain('--root is not accepted');
});

it('ia workspaces --help lists the seven forms', async () => {
  const help = await run(['workspaces', '--help']);
  expect(help.exitCode).toBe(0);
  for (const form of [
    'ia workspaces list [--json]',
    'ia workspaces add [directory] [--id <id>] [--label <text>] [--json]',
    'ia workspaces find <folder> [--depth <n>] [--apply] [--yes] [--json]',
    'ia workspaces remove <id|directory> [--json]',
    'ia workspaces registered [--json]',
    'ia workspaces register [directory] [--id <id>] [--label <text>] [--yes] [--json]',
    'ia workspaces unregister <id|directory> [--yes] [--json]',
  ])
    expect(help.stdout).toContain(form);
});

it('an invalid --id is a usage error before any state is read or root discovered', async () => {
  const { home: at, env } = home(),
    root = workspaceAt(resolve(scratch('workspaces'), 'repo'));
  mkdirSync(at, { recursive: true });
  writeFileSync(resolve(at, TRACKED_FILE), '{ not json');
  // Malformed tracked file, valid root: the id is still the first thing refused.
  const withRoot = await run(['workspaces', 'add', root, '--id', '.bad'], { env });
  expect(withRoot.exitCode, withRoot.stderr).toBe(2);
  expect(flat(withRoot.stderr)).toContain('--id must start with a letter or digit');
  // No directory given and none holding the cwd: the id still comes before root discovery.
  const noRoot = await run(['workspaces', 'add', '--id', '.bad'], { env, cwd: scratch('workspaces') });
  expect(noRoot.exitCode, noRoot.stderr).toBe(2);
  expect(readFileSync(resolve(at, TRACKED_FILE), 'utf8')).toBe('{ not json');
});

it('find given a link or a dot folder walks nothing and reports the folder as given', async () => {
  const { env } = home(),
    parent = scratch('workspaces'),
    target = workspaceAt(resolve(parent, 'target'), 'target'),
    link = resolve(parent, 'link'),
    dotted = workspaceAt(resolve(parent, '.private'), 'private');
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const folder of [link, dotted]) {
    const result = await run(['workspaces', 'find', folder, '--json'], { env });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      version: 1,
      folder: folder === link ? link : realpathSync(folder),
      found: [],
      applied: false,
      added: [],
    });
  }
});

it('below the table width, list and find stack each row as its id, then its root, then its state', async () => {
  const { env } = home(),
    parent = scratch('workspaces'),
    id = `w${'x'.repeat(127)}`,
    root = workspaceAt(resolve(parent, 'repo'));
  expect((await run(['workspaces', 'add', root, '--id', id], { env })).exitCode).toBe(0);
  const narrow = { env: { ...env, NO_COLOR: '1' }, isTTY: true, columns: 40 };
  for (const ascii of [[], ['--ascii']]) {
    for (const argv of [
      ['workspaces', 'list', ...ascii],
      ['workspaces', 'find', parent, ...ascii],
    ]) {
      const result = await run(argv, narrow);
      expect(result.exitCode, result.stderr).toBe(0);
      const lines = result.stdout.split('\n');
      for (const text of lines) expect(text.length, `${argv.join(' ')}: ${text}`).toBeLessThanOrEqual(40);
      // No table header: each row is a block of its own.
      expect(result.stdout).not.toMatch(/ {2}id {2,}state {2}root/);
      const at = lines.findIndex((text) => text.startsWith(`  ${id.slice(0, 8)}`));
      expect(at, result.stdout).toBeGreaterThan(-1);
      expect(lines[at + 1]).toMatch(/^ {4}\S/);
      expect(lines[at + 1]!.endsWith(`${sep}repo`)).toBe(true);
      expect(lines[at + 2]).toMatch(argv[1] === 'list' ? /^ {4}\S+ present$/ : /^ {4}\S+ tracked$/);
    }
  }
  // Wide enough for the table, the same rows keep its columns.
  const wide = await run(['workspaces', 'list'], { ...narrow, columns: 80 });
  expect(wide.stdout).toMatch(/ {2}id {2,}state {2,}root/);
});

it('at 16 columns every stacked line of a missing row fits, in ASCII and Unicode', async () => {
  const { env } = home(),
    id = `w${'x'.repeat(127)}`,
    root = workspaceAt(resolve(scratch('workspaces'), 'repo'));
  expect((await run(['workspaces', 'add', root, '--id', id], { env })).exitCode).toBe(0);
  rmSync(root, { recursive: true });
  for (const ascii of [[], ['--ascii']]) {
    const result = await run(['workspaces', 'list', ...ascii], {
      env: { ...env, NO_COLOR: '1' },
      isTTY: true,
      columns: 16,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const lines = result.stdout.split('\n'),
      at = lines.findIndex((text) => /^ *wx/.test(text));
    expect(at, result.stdout).toBeGreaterThan(-1);
    const block = lines.slice(at, at + 3);
    for (const text of block) expect(text.length, `${ascii.join('')}: ${text}`).toBeLessThanOrEqual(16);
    expect(block[2]).toMatch(/miss/);
  }
});

it('stacked rows fit every width capabilities accept, from 1 to 80 columns', () => {
  const rows = [
    { id: `w${'x'.repeat(127)}`, state: 'present', root: `${sep}${'r'.repeat(60)}${sep}repo` },
    { id: 'gone', state: 'missing', root: `${sep}old` },
    { id: 'n', state: 'new', root: `${sep}n` },
  ] as const;
  for (const ascii of [false, true])
    for (let width = 1; width <= 80; width += 1)
      for (const text of stacked(rows, { color: false, ascii, width }))
        expect(text.length, `${ascii ? 'ascii' : 'unicode'} ${width}: ${text}`).toBeLessThanOrEqual(width);
});

it('list keeps to 80 columns with a 128-character id, and --json keeps it whole', async () => {
  const { env } = home(),
    id = `w${'x'.repeat(127)}`,
    root = workspaceAt(resolve(scratch('workspaces'), 'repo'));
  expect((await run(['workspaces', 'add', root, '--id', id], { env })).exitCode).toBe(0);
  const listed = await run(['workspaces', 'list'], { env, columns: 80 });
  expect(listed.exitCode, listed.stderr).toBe(0);
  for (const text of listed.stdout.split('\n')) expect(text.length, text).toBeLessThanOrEqual(80);
  expect(listed.stdout).toContain(id.slice(0, 8));
  expect(JSON.parse((await run(['workspaces', 'list', '--json'], { env })).stdout).workspaces[0].id).toBe(id);
});
it('prints roots with each control character as visible escape text, and leaves --json unchanged', async () => {
  const { home: at, env } = home(),
    root = `${sep}gone\u001b]0;title\u0007\u001b[2J`,
    row = { id: 'odd', root, added: '2026-01-01T00:00:00.000Z' };
  mkdirSync(at, { recursive: true });
  writeFileSync(resolve(at, TRACKED_FILE), JSON.stringify({ format: 'ia-tracked-workspaces-1', workspaces: [row] }));
  const listed = await run(['workspaces', 'list'], { env });
  expect(listed.exitCode, listed.stderr).toBe(0);
  expect(listed.stdout).not.toMatch(/[\u0007\u001b]/);
  expect(listed.stdout).toContain(`${sep}gone\\u001b]0;title\\u0007\\u001b[2J`);
  const json = await run(['workspaces', 'list', '--json'], { env });
  expect(json.stdout).toBe(
    `{"version":1,"workspaces":[{"id":"odd","root":${JSON.stringify(root)},"label":null,"added":"2026-01-01T00:00:00.000Z","state":"missing"}]}\n`,
  );
});

it('the table aligns wide ids and roots by display width, and never splits a cluster', () => {
  const rows = [
    { id: '工作区', state: 'present', root: `${sep}工作区${sep}${'根'.repeat(60)}${sep}repo` },
    { id: 'plain', state: 'missing', root: `${sep}old` },
    { id: '🧪🧪', state: 'new', root: `${sep}${'🧪'.repeat(60)}` },
  ] as const;
  const caps = { color: false, ascii: false, width: 60 };
  const lines = table(rows, caps);
  // Every state starts at one column: the id column is padded by what the id takes on screen.
  const columns = lines.slice(1).map((text) => stringWidth(text.slice(0, text.search(/[✔▲+]/u))));
  expect(new Set(columns).size, lines.join('\n')).toBe(1);
  for (const text of lines) {
    expect(stringWidth(text), text).toBeLessThanOrEqual(caps.width);
    expect(text).not.toMatch(/\p{Cs}/u);
  }
});

it('stacked rows of wide text fit every width, from 1 to 80 columns, and never split a cluster', () => {
  const rows = [
    { id: '工作区'.repeat(20), state: 'present', root: `${sep}${'根'.repeat(60)}${sep}repo` },
    { id: '🧪'.repeat(20), state: 'missing', root: `${sep}${'🧪'.repeat(40)}` },
  ] as const;
  for (const ascii of [false, true])
    for (let width = 1; width <= 80; width += 1)
      for (const text of stacked(rows, { color: false, ascii, width })) {
        expect(stringWidth(text), `${ascii ? 'ascii' : 'unicode'} ${width}: ${text}`).toBeLessThanOrEqual(width);
        expect(text).not.toMatch(/\p{Cs}/u);
      }
});

it('list keeps a CJK and emoji root inside the terminal width', async () => {
  const { env } = home(),
    root = workspaceAt(resolve(scratch('workspaces'), `工作区🧪${'根'.repeat(40)}`), 'demo');
  expect((await run(['workspaces', 'add', root], { env })).exitCode).toBe(0);
  const listed = await run(['workspaces', 'list'], { env: { ...env, NO_COLOR: '1' }, isTTY: true, columns: 60 });
  const row = listed.stdout.split('\n').find((text) => text.includes('demo'))!;
  expect(stringWidth(row), row).toBeLessThanOrEqual(60);
  expect(row).not.toMatch(/\p{Cs}/u);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'list reports a root it cannot read as unreadable, by a real chmod',
  async () => {
    const { env } = home(),
      guarded = resolve(scratch('workspaces'), 'guarded'),
      root = workspaceAt(resolve(guarded, 'repo'), 'demo');
    expect((await run(['workspaces', 'add', root], { env })).exitCode).toBe(0);
    chmodSync(guarded, 0o000);
    try {
      const listed = await run(['workspaces', 'list', '--json'], { env });
      expect(JSON.parse(listed.stdout).workspaces[0].state).toBe('unreadable');
      const human = await run(['workspaces', 'list'], { env: { ...env, NO_COLOR: '1' }, isTTY: true, columns: 80 });
      expect(flat(human.stdout)).toContain('1 tracked: 0 present, 0 missing, 1 unreadable.');
      expect(human.stdout).toMatch(/unreadable {2}/);
    } finally {
      chmodSync(guarded, 0o755);
    }
  },
);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'add refuses a root it cannot read as unreadable, not as holding no .ia/src, by a real chmod',
  async () => {
    const { env } = home(),
      guarded = resolve(realpathSync(scratch('workspaces')), 'guarded'),
      root = workspaceAt(resolve(guarded, 'repo'), 'demo');
    // Denied at a parent the real path itself fails; denied at the root only the look at .ia/src does.
    for (const denied of [guarded, root]) {
      chmodSync(denied, 0o000);
      try {
        const refused = await run(['workspaces', 'add', root, '--json'], { env });
        expect(refused.exitCode).toBe(3);
        const body = JSON.parse(refused.stdout);
        expect(body.code).toBe('IA-DB-ROOT-INVALID');
        expect(body.message).toBe(`${root} cannot be read (EACCES), so ia cannot tell whether it is a workspace`);
        expect(body.message).not.toContain('holds no .ia/src');
        expect(body.next).toContain(`"ia workspaces add ${spelled(root)}"`);
        expect(body.next).not.toContain('ia init');
      } finally {
        chmodSync(denied, 0o755);
      }
    }
    expect((await run(['workspaces', 'add', root], { env })).exitCode).toBe(0);
  },
);

it('remove and find --apply stop at the signal while a live owner holds the lock, leaving that lock and the list', async () => {
  const { home: at, env } = home(),
    folder = scratch('workspaces-signal'),
    kept = workspaceAt(resolve(folder, 'kept'), 'kept');
  workspaceAt(resolve(folder, 'fresh'), 'fresh');
  expect((await run(['workspaces', 'add', kept], { env })).exitCode).toBe(0);
  const listed = readFileSync(resolve(at, TRACKED_FILE));
  // Another owner on this host, still running (this process), holds the store lock throughout.
  const lock = resolve(at, TRACKED_LOCK_FILE);
  writeFileSync(
    lock,
    JSON.stringify({
      token: 'planted',
      start: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      host: hostname(),
      pid: process.pid,
    }),
  );
  const before = readFileSync(lock);
  for (const argv of [
    ['workspaces', 'remove', 'kept'],
    ['workspaces', 'find', folder, '--apply', '--yes'],
  ]) {
    const controller = new AbortController();
    const pending = run(argv, { env, signal: controller.signal });
    await new Promise((settled) => setTimeout(settled, 100));
    const signalled = performance.now();
    controller.abort();
    expect((await pending).exitCode, argv.join(' ')).toBe(130);
    expect(performance.now() - signalled).toBeLessThan(3_000);
    expect(readFileSync(lock).equals(before)).toBe(true);
    expect(readFileSync(resolve(at, TRACKED_FILE)).equals(listed)).toBe(true);
  }
});

it('the list summary counts each state, and names unreadable only when a row is', () => {
  const of = (...states: ('present' | 'missing' | 'unreadable')[]) => listSummary(states.map((state) => ({ state })));
  expect(of('present', 'present')).toBe('2 tracked: 2 present, 0 missing.');
  expect(of('present', 'missing', 'missing')).toBe('3 tracked: 1 present, 2 missing.');
  expect(of('unreadable', 'present', 'missing', 'unreadable')).toBe('4 tracked: 1 present, 1 missing, 2 unreadable.');
  expect(of('unreadable')).toBe('1 tracked: 0 present, 0 missing, 1 unreadable.');
});
