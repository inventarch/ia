import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import ts from 'typescript-compiler-api';
import { isEntry } from './is-entry.mjs';
import { packageManagerCommand } from './package-manager.mjs';
// This leaf helper must not import testing: Nx follows test imports into consumers' dependency closures.

/** Links a file. Windows grants file links only with a privilege (Developer Mode or elevation): without it, EPERM, and false. */
const fileLink = (target: string, path: string): boolean => {
  try {
    symlinkSync(target, path, 'file');
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
};

const root = resolve(import.meta.dirname, '../..');
function scratch(run: (base: string) => void): void {
  const base = mkdtempSync(resolve(tmpdir(), 'tools entry '));
  try {
    run(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

it('matches the invoked path before resolving anything, and nothing without one', () => {
  // A plain `node tools/x.mjs` must not depend on realpath: this path does not exist, so resolving it would fail.
  const missing = resolve(tmpdir(), 'tools entry never created', 'main.mjs');
  expect(isEntry(missing, pathToFileURL(missing).href)).toBe(true);
  expect(isEntry(undefined, pathToFileURL(missing).href)).toBe(false);
});

it('compares real paths when a link reaches the tool, such as a linked checkout', () => {
  scratch((base) => {
    const tools = resolve(base, 'tools'),
      main = resolve(tools, 'main.mjs'),
      url = pathToFileURL(main).href,
      linked = resolve(base, 'linked checkout');
    mkdirSync(tools);
    writeFileSync(main, '');
    writeFileSync(resolve(tools, 'other.mjs'), '');
    // A directory junction needs no privilege on Windows; a file link does, and has its own case below.
    symlinkSync(tools, linked, 'junction');
    expect(isEntry(resolve(linked, 'main.mjs'), url)).toBe(true);
    expect(isEntry(resolve(linked, 'other.mjs'), url)).toBe(false);
    expect(isEntry(resolve(base, 'missing.mjs'), url)).toBe(false);
    // A path through a file, or with a name too long for the file system, names no file either: it cannot be the entry.
    expect(isEntry(resolve(main, 'main.mjs'), url)).toBe(false);
    expect(isEntry(resolve(base, 'x'.repeat(300)), url)).toBe(false);
  });
});

it('compares real paths when a file link reaches the tool', (context) => {
  scratch((base) => {
    const tools = resolve(base, 'tools'),
      main = resolve(tools, 'main.mjs'),
      url = pathToFileURL(main).href;
    mkdirSync(tools);
    writeFileSync(main, '');
    if (!fileLink(main, resolve(base, 'tool'))) return context.skip('Windows denied file symlink creation (EPERM)');
    expect(isEntry(resolve(base, 'tool'), url)).toBe(true);
  });
});

it('throws rather than answering "not the entry" when a path is a link loop', (context) => {
  // Answering false would let a tool exit 0 having done nothing.
  scratch((base) => {
    const main = resolve(base, 'main.mjs'),
      url = pathToFileURL(main).href;
    writeFileSync(main, '');
    if (!fileLink(resolve(base, 'b'), resolve(base, 'a')))
      return context.skip('Windows denied file symlink creation (EPERM)');
    symlinkSync(resolve(base, 'a'), resolve(base, 'b'), 'file');
    expect(() => isEntry(resolve(base, 'a'), url)).toThrow(/ELOOP/);
  });
});

// A Windows mode keeps only the read-only attribute, so it cannot make a directory unreadable.
it.skipIf(process.platform === 'win32')(
  'throws rather than answering "not the entry" when a directory on the path cannot be read',
  () => {
    // Answering false would let a tool exit 0 having done nothing.
    scratch((base) => {
      const main = resolve(base, 'main.mjs'),
        url = pathToFileURL(main).href,
        locked = resolve(base, 'locked');
      writeFileSync(main, '');
      // Root reads a directory whatever its mode; the gate has no skip condition for root, so the case returns early
      // instead.
      if (process.getuid?.() === 0) return;
      mkdirSync(resolve(locked, 'sub'), { recursive: true });
      chmodSync(locked, 0o000);
      try {
        expect(() => isEntry(resolve(locked, 'sub/main.mjs'), url)).toThrow(/EACCES/);
      } finally {
        chmodSync(locked, 0o700);
      }
    });
  },
);

it('leaves no source with the old spelling of the check, resolving process.argv[1] and comparing it with ===', () => {
  // Comparing the resolved invoked path with the module's own path never matches through a link, so the tool exits 0
  // having done nothing. Only that spelling is caught: reversed operands, a URL comparison or a variable would pass,
  // and none is in the tree. The pattern and its sample are assembled so this file does not match itself.
  const invokedOnly = new RegExp(['resolve\\(process', '\\.argv\\[1\\]\\)\\s*==='].join(''));
  expect(
    invokedOnly.test(
      ['if (process.argv[1] !== undefined && resolve(process', '.argv[1]) === fileURLToPath(import.meta.url)) {'].join(
        '',
      ),
    ),
  ).toBe(true);
  const skip = new Set(['node_modules', 'dist', '.git', '.nx', 'artifacts', 'coverage']),
    found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name) && invokedOnly.test(readFileSync(path, 'utf8')))
        found.push(relative(root, path).replaceAll('\\', '/'));
    }
  };
  for (const area of ['apps', 'packages', 'tools', '.ia/src']) walk(resolve(root, area));
  expect(found).toEqual([]);
});

it('keeps every copy of the check the same function as @inventarch/runtime/entry, whose cases then cover each', () => {
  // This directory repeats the runtime helper without dependencies. The JavaScript copy spells its type assertion
  // as a JSDoc cast; compare complete parsed bodies. This task hashes the whole tree.
  const body = (path: string): string | undefined =>
    /^export function isEntry\([^)]*\)[^{\n]*\{\n([\s\S]*?)\n\}/m.exec(
      readFileSync(resolve(root, path), 'utf8').replaceAll('\r\n', '\n'),
    )?.[1];
  const runtime = body('packages/runtime/src/entry.ts');
  expect(runtime).toContain('realpathSync(argv1) === realpathSync(self)');
  // Export formatting may wrap the JS/JSDoc and TS forms differently. Compare
  // their complete parsed bodies, preserving tokens and string literal bytes.
  const canonical = (value: string | undefined): string => {
    expect(value).toBeDefined();
    return ts
      .createPrinter({ removeComments: true })
      .printFile(ts.createSourceFile('entry.ts', `function check() {${value}}`, ts.ScriptTarget.Latest, true));
  };
  expect(
    canonical(
      body('tools/entry/is-entry.mjs')?.replace(
        '/** @type {NodeJS.ErrnoException} */ (error)',
        '(error as NodeJS.ErrnoException)',
      ),
    ),
  ).toBe(canonical(runtime));
});

it.each(['pnpm.cjs', 'pnpm.mjs', 'pnpm.js', 'pnpm'])(
  'executes the Node package-manager launcher %s with literal argv and inherited execution options',
  (name) => {
    const base = mkdtempSync(resolve(tmpdir(), 'tools entry package manager '));
    try {
      const launcher = resolve(base, name),
        args = ['argument with spaces', '$() & ; | "quoted"'];
      writeFileSync(
        launcher,
        '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), marker: process.env.IA_LAUNCHER_PROBE }));\n',
      );
      const invocation = packageManagerCommand(launcher, args);
      const result = spawnSync(invocation.command, invocation.args, {
        cwd: base,
        env: { ...process.env, IA_LAUNCHER_PROBE: 'bounded child' },
        timeout: 10_000,
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ args, cwd: base, marker: 'bounded child' });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

it('runs a real native launcher directly from a path with spaces and preserves its failure status', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'tools entry native manager '));
  try {
    const launcher = resolve(base, process.platform === 'win32' ? 'pnpm native.exe' : 'pnpm native');
    copyFileSync(process.execPath, launcher);
    chmodSync(launcher, 0o755);
    const invocation = packageManagerCommand(launcher, [
      '-e',
      'process.stdout.write(process.argv[1]); process.exitCode = 17',
      'literal & argument',
    ]);
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: base,
      timeout: 10_000,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(17);
    expect(result.stdout).toBe('literal & argument');
  } finally {
    // Windows can hold the executable it just ran for a moment after the child exits.
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const NOT_REGULAR_LAUNCHER = /^Package-manager launcher must be a regular file$/,
  MISSING_LAUNCHER = /^ENOENT: no such file or directory, stat /;
it('refuses a missing launcher with its stat error and a directory as not a regular file', () => {
  scratch((base) => {
    expect(() => packageManagerCommand(resolve(base, 'missing'), [])).toThrow(MISSING_LAUNCHER);
    expect(() => packageManagerCommand(base, [])).toThrow(NOT_REGULAR_LAUNCHER);
    // A directory junction needs no privilege on Windows, and the launcher it reaches is still a directory.
    symlinkSync(base, resolve(base, 'directory link'), 'junction');
    expect(() => packageManagerCommand(resolve(base, 'directory link'), [])).toThrow(NOT_REGULAR_LAUNCHER);
  });
});

it('refuses a dangling launcher with its stat error', (context) => {
  scratch((base) => {
    if (!fileLink(resolve(base, 'missing'), resolve(base, 'dangling')))
      return context.skip('Windows denied file symlink creation (EPERM)');
    expect(() => packageManagerCommand(resolve(base, 'dangling'), [])).toThrow(MISSING_LAUNCHER);
  });
});

// Windows has no FIFOs.
it.skipIf(process.platform === 'win32')('refuses a FIFO launcher as not a regular file', () => {
  scratch((base) => {
    const fifo = resolve(base, 'pnpm fifo');
    expect(spawnSync('mkfifo', [fifo], { timeout: 10_000 }).status).toBe(0);
    expect(() => packageManagerCommand(fifo, [])).toThrow(NOT_REGULAR_LAUNCHER);
  });
});

it('follows a link to a launcher and judges the file it reaches', (context) => {
  scratch((base) => {
    const target = resolve(base, 'pnpm.cjs'),
      link = resolve(base, 'pnpm');
    writeFileSync(target, '#!/usr/bin/env node\n');
    if (!fileLink(target, link)) return context.skip('Windows denied file symlink creation (EPERM)');
    expect(packageManagerCommand(link, ['install'], 'node')).toEqual({ command: 'node', args: [link, 'install'] });
  });
});

it.skipIf(process.platform === 'win32')('rethrows the open error for a launcher it cannot read', () => {
  // Root reads a file whatever its mode; the gate has no skip condition for root, so the case returns early instead.
  if (process.getuid?.() === 0) return;
  scratch((base) => {
    const launcher = resolve(base, 'pnpm.cjs');
    writeFileSync(launcher, '#!/usr/bin/env node\n');
    chmodSync(launcher, 0o000);
    expect(() => packageManagerCommand(launcher, [])).toThrow(/^EACCES: permission denied, open /);
  });
});

it('refuses absent, nonregular and unsupported package-manager launchers before spawning', () => {
  scratch((base) => {
    expect(() => packageManagerCommand(resolve(base, 'missing'), [])).toThrow();
    expect(() => packageManagerCommand(base, [])).toThrow();
    for (const name of ['pnpm', 'pnpm.js', 'pnpm.exe']) {
      const path = resolve(base, name);
      writeFileSync(path, '#!/bin/sh\nexit 0\n');
      expect(() => packageManagerCommand(path, [])).toThrow('Unsupported package-manager launcher');
    }
  });
});
