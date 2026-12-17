import { createHash } from 'node:crypto';
import { canonicalRoot, stableSerialize } from '@inventarch/graph';
import type { RevisionSource } from '@inventarch/graph';
import type { Location } from '@inventarch/language';
import { DbError } from '../errors.js';
import { Reader } from '../handle.js';
import type { ReadOptions } from '../handle.js';
import { exactUtf8, inputOptions, pathKey, readInputs, safePath } from '../inputs.js';
import type { InputOptions, InputSnapshot } from '../inputs.js';
import { sourceLimits } from '../limits.js';
import type { AnalysisSignal, InputLimits } from '../limits.js';
import { declaredReaches, viewBuilder } from '../view.js';
import type { View, ViewOptions } from '../view.js';
import type { LockedPackage } from '../distribution/contracts.js';
export type { ReadOptions, ReadHandle } from '../handle.js';
export type { InputOptions } from '../inputs.js';
export { ANALYSIS_LIMITS, INPUT_LIMITS } from '../limits.js';
export type { AnalysisSignal, InputLimits } from '../limits.js';

/**
 * What an editor database reads (`InputOptions`) and how it admits (`ViewOptions`). D13 `checks`: `strict`, the
 * default for every caller that does not ask, admits a `@check` only when its runner is built in, as every released
 * reader has it; `structural` admits one naming any single evaluator, for the authoring paths that judge a candidate as
 * `ia validate` admits the workspace. The snapshot, its `preview` drafts, its candidates and every update or refresh
 * admit alike. Evidence is listed only when `evidence` asks for it, which the authoring paths never do. D10
 * `conformance: 'verify'` verifies COMP-KERNEL and COMP-FIXTURES for the snapshot, its drafts, its candidates and every
 * update or refresh alike; without it nothing runs.
 */
export interface EditorOptions extends InputOptions {
  readonly checks?: 'strict' | 'structural';
  readonly conformance?: 'verify';
}
/** The view options `options` selects: each only when asked, else every existing reader's defaults. */
const viewOf = (options: EditorOptions): ViewOptions => ({
  ...(options.checks === 'structural' ? { checks: 'structural' as const } : {}),
  ...(options.conformance === 'verify' ? { conformance: 'verify' as const } : {}),
});

export interface Overlay {
  readonly path: string;
  readonly text: string | null;
  readonly version: number;
}
export interface EditorSource extends RevisionSource {
  readonly origin: 'local' | 'embedded' | 'explicit' | 'adopted' | 'installed';
  readonly writable: boolean;
  readonly dirty: boolean;
  readonly version?: number;
  readonly hash: string;
}
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
/**
 * The captured inputs with each overlay in place. An overlay is refused (IA-DB-DRAFT-INVALID) past the reader's
 * per-file byte limit in UTF-8 bytes, as its file would be, and so are overlays that take the sources past the total
 * byte or file limit: every source counts but the embedded or explicit floor, which is not the workspace's. Nothing is
 * copied before that: an overlay's type and UTF-8 length are judged first, then whether it is exact UTF-8, with no lone
 * surrogate (`exactUtf8`), and the batch's totals before its fingerprint serializes it.
 */
function overlayInputs(
  input: InputSnapshot,
  changes: readonly Overlay[],
  locations: Readonly<Record<string, Location>> = {},
  limits: InputLimits = sourceLimits(undefined),
  candidate = false,
): InputSnapshot {
  const sources = new Map(input.sources.map((s) => [pathKey(s.path), s])),
    seen = new Set<string>();
  for (const change of changes) {
    const path = canonicalRoot(change.path),
      key = pathKey(path),
      previous = sources.get(key);
    if (
      path !== change.path ||
      !path.startsWith('.ia/src/') ||
      !path.endsWith('.ia') ||
      /[\u0000-\u001f<>:"|?*]/.test(path) ||
      !Number.isSafeInteger(change.version) ||
      change.version < 0 ||
      seen.has(key) ||
      (previous !== undefined && previous.path !== path) ||
      (change.text !== null && typeof change.text !== 'string')
    )
      throw new DbError('IA-DB-DRAFT-INVALID', 'Invalid, duplicate or aliased editor overlay');
    if (change.text !== null && Buffer.byteLength(change.text, 'utf8') > limits.fileBytes)
      throw new DbError(
        'IA-DB-DRAFT-INVALID',
        `${candidate ? 'Candidate' : 'Editor overlay'} exceeds ${limits.fileBytes} bytes: ${path}; split it or move it out of .ia/src`,
      );
    if (change.text !== null && !exactUtf8(change.text))
      throw new DbError('IA-DB-DRAFT-INVALID', 'Invalid, duplicate or aliased editor overlay');
    safePath(input.root, path);
    seen.add(key);
    if (pathKey(path).startsWith('.ia/src/floor/') && input.floorOrigin !== 'local')
      throw new DbError('IA-DB-DRAFT-INVALID', 'Virtual floor sources are read-only');
    if (previous !== undefined && previous.location.provenance !== 'workspace' && !key.startsWith('.ia/src/floor/'))
      throw new DbError('IA-DB-DRAFT-INVALID', 'Non-workspace sources are read-only');
    if (change.text === null) {
      sources.delete(key);
      continue;
    }
    const location: Location =
      previous?.location ??
      locations[key] ??
      (key.startsWith('.ia/src/floor/')
        ? { placement: { kind: 'floor', band: 10, reach: '' }, provenance: 'bootstrap' }
        : { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' });
    sources.set(key, Object.freeze({ path, text: change.text, location }));
  }
  const ordered = Object.freeze([...sources.values()].sort((a, b) => a.path.localeCompare(b.path)));
  if (changes.length > 0) {
    const counted = ordered.filter(
      (source) => input.floorOrigin === 'local' || !pathKey(source.path).startsWith('.ia/src/floor/'),
    );
    if (counted.length > limits.files)
      throw new DbError(
        'IA-DB-DRAFT-INVALID',
        candidate
          ? `Candidate sources exceed ${limits.files} files; reduce the proposal or the workspace sources`
          : `Editor sources exceed ${limits.files} files with these overlays; close some buffers`,
      );
    let bytes = 0;
    for (const source of counted)
      if ((bytes += Buffer.byteLength(source.text, 'utf8')) > limits.totalBytes)
        throw new DbError(
          'IA-DB-DRAFT-INVALID',
          candidate
            ? `Candidate sources exceed ${limits.totalBytes} bytes in all; reduce the proposal or the workspace sources`
            : `Editor sources exceed ${limits.totalBytes} bytes in all with these overlays; shrink or close the largest buffers`,
        );
  }
  // A buffer may add a file to an existing or new system folder; disk refresh owns removal of empty directories.
  const folders = Object.freeze(
    [
      ...new Set([
        ...input.folders,
        ...ordered.flatMap((s) => (s.path.startsWith('.ia/src/systems/') ? [s.path.split('/')[3]!] : [])),
      ]),
    ].sort(),
  );
  return Object.freeze({
    ...input,
    sources: ordered,
    folders,
    fingerprint: digest(
      stableSerialize({
        sources: ordered,
        folders,
        floorOrigin: input.floorOrigin,
        ...(input.activation ? { activation: input.activation } : {}),
      }),
    ),
  });
}

/**
 * Privileged local inspection. This type is not exported by the remote Door. `signal` stops the snapshot's own analysis
 * between steps, and is checked once more before the snapshot is returned, so one whose root view's evaluation runs
 * past a stop is closed and never returned; the snapshot keeps no signal for the views it builds later.
 */
export class EditorSnapshot extends Reader {
  readonly sources: readonly EditorSource[];
  readonly installed: readonly LockedPackage[];
  /** How this snapshot admits, which its candidates keep. */
  #view: ViewOptions;
  /** The limits its overlays were held to, which its candidates keep. */
  #limits: InputLimits;
  constructor(
    input: InputSnapshot,
    changes: readonly Overlay[] = [],
    options: EditorOptions & { readonly candidate?: boolean } = {},
    signal?: AnalysisSignal,
  ) {
    const view = viewOf(options),
      limits = sourceLimits(options.limits),
      captured = overlayInputs(input, changes, options.locations, limits, options.candidate === true),
      build = viewBuilder(captured, view, signal),
      rootView = build(undefined, undefined, signal);
    super(
      {
        inputs: captured,
        build,
        rootView,
        cache: { state: 'disabled', observations: [] },
        views: new Map([['["",null]', rootView]]),
        reaches: declaredReaches(captured.sources),
      },
      options.locations,
      view,
      limits,
    );
    this.#view = view;
    this.#limits = limits;
    const overlays = new Map(changes.map((c) => [pathKey(c.path), c])),
      savedSources = new Map(input.sources.map((s) => [s.path, s.text]));
    this.sources = Object.freeze(
      captured.sources.map((source) => {
        const virtual = source.path.startsWith('.ia/src/floor/') && input.floorOrigin !== 'local';
        const overlay = overlays.get(pathKey(source.path));
        const installed = source.path.startsWith('.ia/distributions/');
        return Object.freeze({
          ...source,
          origin: installed
            ? ('installed' as const)
            : source.path.startsWith('.ia/adopted/')
              ? ('adopted' as const)
              : virtual
                ? (input.floorOrigin as 'embedded' | 'explicit')
                : ('local' as const),
          writable:
            !virtual &&
            !installed &&
            (source.location.provenance === 'workspace' || source.location.placement.kind === 'floor'),
          dirty: overlay !== undefined && savedSources.get(source.path) !== source.text,
          ...(overlay === undefined ? {} : { version: overlay.version }),
          hash: digest(source.text),
        });
      }),
    );
    this.installed = captured.installed ?? [];
    Object.freeze(this);
    kept(this, signal);
  }
  inspect(options: Omit<ReadOptions, 'within'> = {}): View {
    return this.view(options);
  }
  candidate(changes: readonly Overlay[]): EditorSnapshot {
    return new EditorSnapshot(this.capturedInputs, changes, { ...this.#view, limits: this.#limits, candidate: true });
  }
}

function capture(
  root: string,
  options: EditorOptions,
  changes: readonly Overlay[] = [],
  signal?: AnalysisSignal,
): { saved: InputSnapshot; current: EditorSnapshot } {
  // The signal stops this capture's reads and analysis, each attempt's first read checking it first, and is given to
  // nothing that outlives it. A source change is retried only while the signal does not ask to stop, so a stop's
  // reason is thrown as it is, even one that is itself a source change.
  const read: EditorOptions = signal === undefined ? options : { ...options, signal };
  for (let attempt = 0; attempt < 3; attempt++) {
    let current: EditorSnapshot | undefined;
    try {
      const saved = readInputs(root, read);
      current = new EditorSnapshot(saved, changes, options, signal);
      if (readInputs(root, read).fingerprint === saved.fingerprint) return { saved, current };
    } catch (error) {
      current?.close();
      if (!(error instanceof DbError) || error.code !== 'IA-DB-SOURCE-CHANGED') throw error;
      signal?.throwIfAborted();
    }
    current?.close();
  }
  throw new DbError('IA-DB-SOURCE-CHANGED', 'Source inputs changed during three consecutive editor snapshot attempts');
}
/**
 * The last check before a snapshot is returned, and before a capture or update is kept: the root view's evaluation,
 * its last step, or a capture's second read, may have run past a stop, which then keeps nothing; the snapshot made is
 * closed.
 */
function kept(snapshot: EditorSnapshot, signal: AnalysisSignal | undefined): void {
  try {
    signal?.throwIfAborted();
  } catch (error) {
    snapshot.close();
    throw error;
  }
}

/**
 * Atomic rebuild: a failed capture never replaces a usable view. No cache is published. A capture or update stopped by
 * its signal is a failed one: the snapshot, saved inputs, overlay versions and generation stay as they were, and the
 * next update starts from them. The signal is checked once more after its last step, before the result is kept, so a
 * stop asked for during the root view's evaluation keeps nothing. The constructor's signal is its own argument, else
 * `options.signal`; neither is kept in the reader's options.
 */
export class EditorDatabase {
  readonly root: string;
  #options: EditorOptions;
  #saved: InputSnapshot;
  #current: EditorSnapshot;
  #versions = new Map<string, { version: number; text: string | null }>();
  #generation = 0;
  #closed = false;
  constructor(root: string, options: EditorOptions = {}, signal: AnalysisSignal | undefined = options.signal) {
    this.#options = Object.freeze({ ...inputOptions(options), ...viewOf(options) });
    const captured = capture(root, this.#options, [], signal);
    kept(captured.current, signal);
    this.#saved = captured.saved;
    this.root = this.#saved.root;
    this.#current = captured.current;
  }
  get generation(): number {
    return this.#generation;
  }
  get savedRevision(): string {
    return this.#saved.fingerprint;
  }
  get current(): EditorSnapshot {
    return this.#current;
  }
  update(changes: readonly Overlay[], refresh = false, signal?: AnalysisSignal): EditorSnapshot {
    if (this.#closed) throw new DbError('IA-DB-CLOSED', 'Editor database is closed');
    for (const change of changes) {
      const previous = this.#versions.get(pathKey(change.path));
      if (
        previous &&
        (change.version < previous.version || (change.version === previous.version && change.text !== previous.text))
      )
        throw new DbError('IA-DB-STALE', 'Overlay version moved backwards or changed bytes without a new version');
    }
    const captured = refresh
      ? capture(this.root, this.#options, changes, signal)
      : { saved: this.#saved, current: new EditorSnapshot(this.#saved, changes, this.#options, signal) };
    kept(captured.current, signal);
    const saved = captured.saved,
      next = captured.current;
    this.#current.close();
    this.#current = next;
    this.#saved = saved;
    this.#versions = new Map(changes.map((c) => [pathKey(c.path), { version: c.version, text: c.text }]));
    this.#generation++;
    return next;
  }
  close(): void {
    this.#closed = true;
    this.#current.close();
  }
}
