import { createHash } from 'node:crypto';
import { canonicalRoot, stableSerialize } from '@inventarch/graph';
import type { Node, RevisionSource } from '@inventarch/graph';
import type { Report } from '@inventarch/compliance';
import type { Location } from '@inventarch/language';
import { DbError } from './errors.js';
import { exactUtf8, pathKey } from './inputs.js';
import type { InputSnapshot } from './inputs.js';
import { sourceLimits } from './limits.js';
import type { InputLimits } from './limits.js';
import { viewBuilder } from './view.js';
import type { RefusedRecord, ViewOptions } from './view.js';

export interface DraftChange {
  readonly path: string;
  readonly text: string;
}
export interface DraftPreview {
  readonly baseRevision: string;
  readonly revision: string;
  readonly records: readonly Node[];
  readonly report: Report;
  readonly refused: readonly RefusedRecord[];
}
/** D12: reuse admission over an immutable in-memory source overlay, held to the reader's source limits. */
export function previewInputs(
  input: InputSnapshot,
  baseRevision: string,
  changes: readonly DraftChange[],
  locations: Readonly<Record<string, Location>> = {},
  view: ViewOptions = {},
  limits: InputLimits = sourceLimits(undefined),
): DraftPreview {
  const invalid = (message: string): never => {
    throw new DbError('IA-DB-DRAFT-INVALID', message);
  };
  if (!Array.isArray(changes)) invalid('Draft changes must be an array');
  const sources = new Map(input.sources.map((s) => [pathKey(s.path), s])),
    seen = new Set<string>(),
    folders = new Set(input.folders);
  for (const change of changes) {
    if (
      change === null ||
      typeof change !== 'object' ||
      typeof change.path !== 'string' ||
      typeof change.text !== 'string' ||
      Object.keys(change).some((k) => k !== 'path' && k !== 'text')
    )
      invalid('Each draft needs only path and text');
    let path = '';
    try {
      path = canonicalRoot(change.path);
    } catch {
      invalid('Draft path must be canonical and relative');
    }
    if (
      path !== change.path ||
      !path.startsWith('.ia/src/') ||
      !path.endsWith('.ia') ||
      pathKey(path).startsWith('.ia/src/floor/') ||
      /[\u0000-\u001f<>:"|?*]/.test(path)
    )
      invalid('Draft requires a canonical non-floor IA path and valid Unicode text');
    if (Buffer.byteLength(change.text, 'utf8') > limits.fileBytes)
      invalid(`Draft exceeds ${limits.fileBytes} bytes: ${path}; split it or move it out of .ia/src`);
    if (!exactUtf8(change.text)) invalid('Draft requires a canonical non-floor IA path and valid Unicode text');
    const key = pathKey(path),
      previous = sources.get(key);
    if (seen.has(key) || (previous !== undefined && previous.path !== path))
      invalid(`Duplicate or aliased draft path: ${change.path}`);
    seen.add(key);
    const location: Location =
      previous?.location ??
      locations[key] ??
      Object.freeze({ placement: Object.freeze({ kind: 'authored', band: 100, reach: '' }), provenance: 'workspace' });
    sources.set(key, Object.freeze({ path: path, text: change.text, location }));
    const segments = path.split('/');
    if (segments[2] === 'systems' && segments.length >= 5) folders.add(segments[3]!);
  }
  const ordered: readonly RevisionSource[] = Object.freeze(
    [...sources.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  );
  if (changes.length > 0) {
    const counted = ordered.filter(
      (source) => input.floorOrigin === 'local' || !pathKey(source.path).startsWith('.ia/src/floor/'),
    );
    if (counted.length > limits.files)
      invalid(`Draft sources exceed ${limits.files} files; remove sources or move them out of .ia/src`);
    let bytes = 0;
    for (const source of counted)
      if ((bytes += Buffer.byteLength(source.text, 'utf8')) > limits.totalBytes)
        invalid(`Draft sources exceed ${limits.totalBytes} bytes in all; reduce the sources`);
  }
  // A draft is previewed without evidence, which only an evidence reader lists.
  const { evidence: _evidence, ...authored } = input;
  const snapshot = Object.freeze({
    ...authored,
    sources: ordered,
    folders: Object.freeze([...folders].sort()),
    fingerprint: createHash('sha256')
      .update(
        stableSerialize({
          sources: ordered,
          folders: [...folders].sort(),
          floorOrigin: input.floorOrigin,
          ...(input.activation ? { activation: input.activation } : {}),
        }),
      )
      .digest('hex'),
  });
  const built = viewBuilder(snapshot, view)();
  return Object.freeze({
    baseRevision,
    revision: built.graph.revision,
    records: Object.freeze([...built.graph.nodes.values()]),
    report: built.report,
    refused: built.refused,
  });
}
