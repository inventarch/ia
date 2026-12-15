import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { evaluate } from '@inventarch/compliance';
import { load } from '@inventarch/graph';
import { buildRegistry, parse } from '@inventarch/language';
import { readInstalledGeneration } from '../src/distribution/reader.js';
import { EditorDatabase, EditorSnapshot } from '../src/editor/index.js';
import { open, readInputs } from '../src/index.js';
import { methodPath, workspace } from './workspace.js';

// Spied, unchanged, so a test can tell in which order a build checks its signal and parses, analyzes, loads and
// evaluates. Kept apart from editor.test.ts, whose conformance cases read these modules unspied.
vi.mock('@inventarch/language', { spy: true });
vi.mock('@inventarch/graph', { spy: true });
vi.mock('@inventarch/compliance', { spy: true });
vi.mock('../src/distribution/reader.js', { spy: true });

it('checks its signal before each parse, each declared reach, each pass and the evaluation of the root view only', () => {
  const root = workspace(),
    editor = new EditorDatabase(root),
    text = readFileSync(resolve(root, methodPath), 'utf8');
  try {
    const spies = { parse, buildRegistry, load, evaluate } as const,
      check = vi.fn();
    for (const spy of [...Object.values(spies), check]) vi.mocked(spy).mockClear();
    editor.update([{ path: methodPath, text: `${text}# checked\n`, version: 2 }], false, {
      aborted: false,
      throwIfAborted: check,
    });
    // Every call in the order it was made: a check is the step just before each parse, registry, load and evaluation.
    const calls = (name: string, spy: unknown) =>
      vi.mocked(spy as typeof check).mock.invocationCallOrder.map((order) => ({ order, name }));
    const sequence = [
      ...calls('check', check),
      ...Object.entries(spies).flatMap(([name, spy]) => calls(name, spy)),
    ].sort((a, b) => a.order - b.order);
    const steps = sequence.filter((call) => call.name !== 'check');
    expect(new Set(steps.map((step) => step.name))).toEqual(new Set(Object.keys(spies)));
    for (const name of Object.keys(spies))
      for (const step of steps.filter((call) => call.name === name)) {
        const index = sequence.indexOf(step);
        expect(sequence[index - 1]?.name, `${name} at ${index}`).toBe('check');
      }
    // A view built later, at another phase, reads no signal.
    vi.mocked(check).mockClear();
    vi.mocked(evaluate).mockClear();
    expect(editor.current.records({ phase: 'learn' }).length).toBeGreaterThan(100);
    expect(evaluate).toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  } finally {
    editor.close();
  }
});
it('keeps no update whose stop arrives while its root view is evaluated, from overlays or from disk', () => {
  const root = workspace(),
    editor = new EditorDatabase(root),
    text = readFileSync(resolve(root, methodPath), 'utf8');
  try {
    const current = editor.current,
      generation = editor.generation,
      reason = new Error('stopped while the root view was evaluated');
    // Every check before the evaluation passes; the stop is asked for once it has begun, as a deadline passes in it.
    const late = () => vi.mocked(evaluate).mock.calls.length > 0;
    for (const refresh of [false, true]) {
      vi.mocked(evaluate).mockClear();
      let stopped: unknown;
      try {
        editor.update([{ path: methodPath, text: `${text}# late\n`, version: 2 }], refresh, {
          get aborted() {
            return late();
          },
          throwIfAborted() {
            if (late()) throw reason;
          },
        });
      } catch (error) {
        stopped = error;
      }
      expect(late()).toBe(true);
      expect(stopped, `refresh ${refresh}`).toBe(reason);
      expect(editor.current).toBe(current);
      expect(editor.generation).toBe(generation);
    }
  } finally {
    editor.close();
  }
});
it('keeps no capture whose stop arrives after the last check of its second read', () => {
  const root = workspace(),
    reason = new Error('stopped after the last check of the second read');
  // A capture reads twice; the stop is asked for once the second read probes for an installation, past its last check.
  vi.mocked(readInstalledGeneration).mockClear();
  const late = () => vi.mocked(readInstalledGeneration).mock.calls.length > 1;
  let stopped: unknown;
  try {
    new EditorDatabase(
      root,
      {},
      {
        get aborted() {
          return late();
        },
        throwIfAborted() {
          if (late()) throw reason;
        },
      },
    ).close();
  } catch (error) {
    stopped = error;
  }
  expect(late()).toBe(true);
  expect(stopped).toBe(reason);
});
it('publishes no cache and returns no handle when its stop arrives after the last check of its second read', () => {
  const root = workspace(),
    graph = resolve(root, '.ia/.iadb/graph.json'),
    reason = new Error('stopped after the last check of the second read');
  // A handle's first build reads twice; the stop is asked for once the second read probes for an installation.
  vi.mocked(readInstalledGeneration).mockClear();
  const late = () => vi.mocked(readInstalledGeneration).mock.calls.length > 1;
  let stopped: unknown;
  try {
    open(root, {
      signal: {
        get aborted() {
          return late();
        },
        throwIfAborted() {
          if (late()) throw reason;
        },
      },
    }).close();
  } catch (error) {
    stopped = error;
  }
  expect(late()).toBe(true);
  expect(stopped).toBe(reason);
  expect(existsSync(graph)).toBe(false);
  // Unstopped, the same handle publishes its cache.
  open(root).close();
  expect(existsSync(graph)).toBe(true);
});
it('returns no snapshot made directly whose stop arrives while its root view is evaluated', () => {
  const input = readInputs(workspace()),
    reason = new Error('stopped while the root view was evaluated');
  vi.mocked(evaluate).mockClear();
  const late = () => vi.mocked(evaluate).mock.calls.length > 0;
  let stopped: unknown;
  try {
    new EditorSnapshot(
      input,
      [],
      {},
      {
        get aborted() {
          return late();
        },
        throwIfAborted() {
          if (late()) throw reason;
        },
      },
    ).close();
  } catch (error) {
    stopped = error;
  }
  expect(late()).toBe(true);
  expect(stopped).toBe(reason);
});
it('stops the first build of a handle opened with a signal between steps, before it parses a source', () => {
  const root = workspace(),
    reason = new Error('stopped once the first read was done');
  // The stop is asked for as the first read ends, when it probes for an installation, before any source is parsed.
  vi.mocked(readInstalledGeneration).mockClear();
  vi.mocked(parse).mockClear();
  const late = () => vi.mocked(readInstalledGeneration).mock.calls.length > 0;
  let stopped: unknown;
  try {
    open(root, {
      cache: false,
      signal: {
        get aborted() {
          return late();
        },
        throwIfAborted() {
          if (late()) throw reason;
        },
      },
    }).close();
  } catch (error) {
    stopped = error;
  }
  expect(stopped).toBe(reason);
  expect(parse).not.toHaveBeenCalled();
});
it('checks its signal in both reads of an update from disk, before each folder it lists and each source it opens', () => {
  const root = workspace(),
    editor = new EditorDatabase(root);
  try {
    const checks = (refresh: boolean): number => {
      const check = vi.fn();
      editor.update([], refresh, { aborted: false, throwIfAborted: check });
      return check.mock.calls.length;
    };
    const local = editor.current.sources.filter((source) => source.origin === 'local').length;
    expect(local).toBeGreaterThan(50);
    // The same analysis either way; from disk, each of the capture's two reads checks before every source it opens.
    expect(checks(true) - checks(false)).toBeGreaterThan(2 * local);
  } finally {
    editor.close();
  }
});
