import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import {
  boundedFilesBelow,
  INVENTORY_LIMITS,
  InventoryError,
  type InventoryLimits,
} from '../src/inventory.js';
import { cleanup, scratch } from './scratch-fixture.js';

afterAll(cleanup);

const linkedDirectory = (target: string, path: string): boolean => {
  try {
    symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
};

const rejected = (read: () => unknown): InventoryError => {
  try {
    read();
  } catch (error) {
    expect(error).toBeInstanceOf(InventoryError);
    return error as InventoryError;
  }
  throw new Error('Expected the inventory to be refused');
};

const limits = (change: Partial<InventoryLimits>): InventoryLimits => ({ ...INVENTORY_LIMITS, ...change });

it('lists ordinary files in order and records a nested directory link without following it', () => {
  const root = scratch('inventory-ordinary');
  mkdirSync(resolve(root, 'inventory/sub'), { recursive: true });
  writeFileSync(resolve(root, 'inventory/a.txt'), 'a');
  writeFileSync(resolve(root, 'inventory/sub/b.txt'), 'b');
  const outside = scratch('inventory-ordinary-outside');
  writeFileSync(resolve(outside, 'private-name.txt'), 'private');
  const linked = linkedDirectory(outside, resolve(root, 'inventory/link'));

  expect(boundedFilesBelow(root, 'inventory')).toEqual([
    'inventory/a.txt',
    ...(linked ? ['inventory/link'] : []),
    'inventory/sub/b.txt',
  ]);
});

it('refuses a linked starting directory without disclosing its external entries', () => {
  const root = scratch('inventory-linked-root');
  const outside = scratch('inventory-linked-root-outside');
  writeFileSync(resolve(outside, 'private-name.txt'), 'private');
  if (!linkedDirectory(outside, resolve(root, 'inventory'))) return;

  const error = rejected(() => boundedFilesBelow(root, 'inventory'));
  expect(error.issue).toBe('root-link');
  expect(error.message).not.toContain('private-name.txt');
});

it('refuses a starting directory whose linked parent resolves outside the workspace', () => {
  const root = scratch('inventory-linked-parent');
  const outside = scratch('inventory-linked-parent-outside');
  mkdirSync(resolve(outside, 'src'));
  if (!linkedDirectory(outside, resolve(root, '.ia'))) return;

  expect(rejected(() => boundedFilesBelow(root, '.ia/src')).issue).toBe('outside-root');
});

it('refuses depth, entry-count and aggregate-path-byte overflow', () => {
  const root = scratch('inventory-limits');
  mkdirSync(resolve(root, 'inventory/a/b'), { recursive: true });
  writeFileSync(resolve(root, 'inventory/one'), '1');
  writeFileSync(resolve(root, 'inventory/two'), '2');

  expect(rejected(() => boundedFilesBelow(root, 'inventory', limits({ maxDepth: 1 }))).issue).toBe('depth-limit');
  expect(rejected(() => boundedFilesBelow(root, 'inventory', limits({ maxEntries: 1 }))).issue).toBe('entry-limit');
  expect(rejected(() => boundedFilesBelow(root, 'inventory', limits({ maxPathBytes: 1 }))).issue).toBe(
    'path-byte-limit',
  );
});
