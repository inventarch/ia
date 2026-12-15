import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { evaluate } from '@inventarch/compliance';
import { load } from '@inventarch/graph';
import { buildRegistry, parse } from '@inventarch/language';
import { canonFileAssessments } from '../src/canon/files.js';
import { readInstalledGeneration } from '../src/distribution/reader.js';
import { EditorDatabase, EditorSnapshot } from '../src/editor/index.js';
import { DbError, open, readInputs } from '../src/index.js';
import { methodPath, workspace } from './workspace.js';

// Spied, unchanged, so a test can tell in which order a build checks its signal and parses, analyzes, loads and
// evaluates. Kept apart from editor.test.ts, whose conformance cases read these modules unspied.
vi.mock('@inventarch/language', { spy: true });
vi.mock('@inventarch/graph', { spy: true });
vi.mock('@inventarch/compliance', { spy: true });
vi.mock('../src/canon/files.js', { spy: true });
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
it('meets a stop asked for while a view is assessed or evaluated before its next evaluation begins', () => {
  const root = workspace(),
    text = readFileSync(resolve(root, methodPath), 'utf8'),
    // The root view's last steps, in order: its canon files assessed, then its report evaluated, unverified and, when
    // the reader verifies conformance, verified.
    steps = () => vi.mocked(canonFileAssessments).mock.calls.length + vi.mocked(evaluate).mock.calls.length;
  for (const options of [{}, { conformance: 'verify' as const }]) {
    const label = options.conformance ?? 'unverified',
      editor = new EditorDatabase(root, options);
    try {
      vi.mocked(canonFileAssessments).mockClear();
      vi.mocked(evaluate).mockClear();
      editor.update([{ path: methodPath, text: `${text}# whole\n`, version: 2 }]);
      const total = steps();
      expect(total, label).toBe(label === 'verify' ? 3 : 2);
      // A stop asked for as each of them begins: it runs, as a step in progress does, and none after it begins.
      for (let stopAt = 1; stopAt <= total; stopAt++) {
        const current = editor.current,
          generation = editor.generation,
          reason = new Error(`stopped at step ${stopAt}`),
          late = () => steps() >= stopAt;
        vi.mocked(canonFileAssessments).mockClear();
        vi.mocked(evaluate).mockClear();
        let stopped: unknown;
        try {
          editor.update([{ path: methodPath, text: `${text}# ${stopAt}\n`, version: 2 + stopAt }], false, {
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
        expect(stopped, `${label}: stopped at ${stopAt} of ${total}`).toBe(reason);
        expect(steps(), `${label}: stopped at ${stopAt} of ${total}`).toBe(stopAt);
        expect(editor.current).toBe(current);
        expect(editor.generation).toBe(generation);
      }
    } finally {
      editor.close();
    }
  }
});
/**
 * A signal that asks to stop once the second read of an installation has returned: the read's last step, past every
 * check the read itself makes, so only the check made after the read can meet it. `reads` counts the reads returned.
 */
const afterSecondRead = async (reason: Error) => {
  const { readInstalledGeneration: read } = await vi.importActual<typeof import('../src/distribution/reader.js')>(
    '../src/distribution/reader.js',
  );
  const state = { reads: 0 };
  vi.mocked(readInstalledGeneration).mockImplementation((...args: Parameters<typeof read>) => {
    const generation = read(...args);
    state.reads++;
    return generation;
  });
  return {
    state,
    signal: {
      get aborted() {
        return state.reads >= 2;
      },
      throwIfAborted() {
        if (state.reads >= 2) throw reason;
      },
    },
    restore: () => vi.mocked(readInstalledGeneration).mockImplementation(read),
  };
};
it('keeps no capture, opened or refreshed, whose stop arrives once its second read has returned', async () => {
  const root = workspace(),
    reason = new Error('stopped once the second read returned'),
    { state, signal, restore } = await afterSecondRead(reason);
  try {
    // Opened: no editor database is returned.
    let stopped: unknown;
    try {
      new EditorDatabase(root, {}, signal).close();
    } catch (error) {
      stopped = error;
    }
    expect(state.reads).toBe(2);
    expect(stopped).toBe(reason);
    // Refreshed from disk: the update is not kept, and the database keeps its snapshot and generation.
    const editor = new EditorDatabase(root);
    try {
      const current = editor.current,
        generation = editor.generation;
      state.reads = 0;
      stopped = undefined;
      try {
        editor.update([], true, signal);
      } catch (error) {
        stopped = error;
      }
      expect(state.reads).toBe(2);
      expect(stopped).toBe(reason);
      expect(editor.current).toBe(current);
      expect(editor.generation).toBe(generation);
    } finally {
      editor.close();
    }
  } finally {
    restore();
  }
});
it('publishes no cache and returns no handle when its stop arrives once its second read has returned', async () => {
  const root = workspace(),
    graph = resolve(root, '.ia/.iadb/graph.json'),
    reason = new Error('stopped once the second read returned'),
    { state, signal, restore } = await afterSecondRead(reason);
  let stopped: unknown;
  try {
    open(root, { signal }).close();
  } catch (error) {
    stopped = error;
  } finally {
    restore();
  }
  expect(state.reads).toBe(2);
  expect(stopped).toBe(reason);
  expect(existsSync(graph)).toBe(false);
  // Unstopped, the same handle publishes its cache.
  open(root).close();
  expect(existsSync(graph)).toBe(true);
});
it('throws a stop whose reason is a source change as it is, retrying no capture, opened or refreshed', () => {
  const root = workspace(),
    controller = new AbortController(),
    reason = new DbError('IA-DB-SOURCE-CHANGED', 'stopped with a reason of the code a capture retries');
  controller.abort(reason);
  const outcome = (make: () => { close(): void }): unknown => {
    try {
      make().close();
    } catch (error) {
      return error;
    }
    return undefined;
  };
  expect(outcome(() => open(root, { cache: false, signal: controller.signal }))).toBe(reason);
  expect(outcome(() => new EditorDatabase(root, {}, controller.signal))).toBe(reason);
  // Refreshed from disk: the same reason, and the database keeps its snapshot and generation.
  const editor = new EditorDatabase(root);
  try {
    const current = editor.current,
      generation = editor.generation;
    expect(outcome(() => editor.update([], true, controller.signal))).toBe(reason);
    expect(editor.current).toBe(current);
    expect(editor.generation).toBe(generation);
  } finally {
    editor.close();
  }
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
