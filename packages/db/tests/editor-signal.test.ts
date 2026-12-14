import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { evaluate } from '@inventarch/compliance';
import { load } from '@inventarch/graph';
import { buildRegistry, parse } from '@inventarch/language';
import { EditorDatabase } from '../src/editor/index.js';
import { methodPath, workspace } from './workspace.js';

// Spied, unchanged, so a test can tell in which order a build checks its signal and parses, analyzes, loads and
// evaluates. Kept apart from editor.test.ts, whose conformance cases read these modules unspied.
vi.mock('@inventarch/language', { spy: true });
vi.mock('@inventarch/graph', { spy: true });
vi.mock('@inventarch/compliance', { spy: true });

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
