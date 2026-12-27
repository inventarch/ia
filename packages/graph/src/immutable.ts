/** Read-only views with inaccessible backing storage; Object.freeze(Map) alone is insufficient. */
export function readonlyMap<K, V>(entries: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
  const backing = new Map(entries);
  const view = Object.create(Map.prototype) as ReadonlyMap<K, V>;
  Object.defineProperties(view, {
    size: { get: () => backing.size },
    get: { value: (key: K) => backing.get(key) },
    has: { value: (key: K) => backing.has(key) },
    entries: { value: () => backing.entries() },
    keys: { value: () => backing.keys() },
    values: { value: () => backing.values() },
    [Symbol.iterator]: { value: () => backing.entries() },
    forEach: {
      value: (callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown) =>
        backing.forEach((value, key) => callback.call(thisArg, value, key, view)),
    },
    set: { value: undefined },
    delete: { value: undefined },
    clear: { value: undefined },
  });
  return Object.freeze(view);
}
export function readonlySet<T>(values: Iterable<T>): ReadonlySet<T> {
  const backing = new Set(values);
  const view = Object.create(Set.prototype) as ReadonlySet<T>;
  Object.defineProperties(view, {
    size: { get: () => backing.size },
    has: { value: (value: T) => backing.has(value) },
    entries: { value: () => backing.entries() },
    keys: { value: () => backing.keys() },
    values: { value: () => backing.values() },
    [Symbol.iterator]: { value: () => backing.values() },
    forEach: {
      value: (callback: (value: T, second: T, set: ReadonlySet<T>) => void, thisArg?: unknown) =>
        backing.forEach((value) => callback.call(thisArg, value, value, view)),
    },
    add: { value: undefined },
    delete: { value: undefined },
    clear: { value: undefined },
  });
  return Object.freeze(view);
}
/**
 * A deeply frozen copy; `value` itself is neither frozen nor held. An object reached by several paths is copied once,
 * and its copy is shared: a graph holds each node and edge in many indexes. Only acyclic structured record data belongs
 * here: no Date, function, resource or class instances.
 */
export function snapshot<T>(value: T): T {
  const copies = new Map<object, unknown>();
  const copyOf = (item: object): unknown => {
    if (item instanceof Map) return readonlyMap([...item].map(([k, v]) => [visit(k), visit(v)] as const));
    if (item instanceof Set) return readonlySet([...item].map(visit));
    if (Array.isArray(item)) return Object.freeze(item.map(visit));
    return Object.freeze(Object.fromEntries(Object.entries(item).map(([k, v]) => [k, visit(v)])));
  };
  const visit = (item: unknown): unknown => {
    if (item === null || typeof item !== 'object') return item;
    let copy = copies.get(item);
    if (copy === undefined) {
      copy = copyOf(item);
      copies.set(item, copy);
    }
    return copy;
  };
  return visit(value) as T;
}
