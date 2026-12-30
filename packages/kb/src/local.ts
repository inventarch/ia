import { readWorkspaceBytes } from '@inventarch/db';
import type { InputOptions } from '@inventarch/db';
import { EditorSnapshot } from '@inventarch/db/editor';
import { INSTALL_PATHS } from '@inventarch/db/distribution';
import { captureWorkspace } from '@inventarch/workspace-runtime';
import type { Capture } from '@inventarch/workspace-runtime';
import {
  RuntimeError,
  deriveWorkKindKnowledge,
  projectWorkKind,
  readBody,
  resolveWorkKindSeat,
} from '@inventarch/runtime';
import type { WorkBasisStanding, WorkMaturity } from '@inventarch/runtime';
import { parse, references } from '@inventarch/language';
import { selectedEdges } from './edges.js';
import type { KnowledgeEdge } from './edges.js';
import { nativeInput } from './foundation.js';
import { digest, fail, frozen, hash, LIMITS, selectedPath } from './format.js';
import { verifySelection } from './package.js';
import type { KnowledgeSelection } from './package.js';
import { readKnowledgeSelection, selectableKnowledgeRecord } from './selection.js';
import type { validateContent } from './validate.js';
import { writeStamp } from './plain-format.js';
export type KnowledgeSelectionOrigin = 'knowledge-json' | 'work-kind' | 'workspace-default';
export type KnowledgeRecord = ReturnType<typeof validateContent>['records'][number] & {
  readonly maturity?: WorkMaturity;
  readonly basisProvisional?: WorkBasisStanding;
};
export interface KnowledgeSnapshot {
  readonly format: 'kb-snapshot' | 'ia.kb.snapshot.v1';
  readonly formatVersion?: 1;
  readonly sourceId: string;
  readonly digest: string;
  readonly nativeGraphRevision: string;
  readonly selectionOrigin: KnowledgeSelectionOrigin;
  /** True when the caller supplied `workKind` (including when Tier 1 `.ia/knowledge.json` took precedence). */
  readonly workKindRequested?: true;
  readonly workKind?: string;
  readonly capture: Capture;
  readonly records: readonly KnowledgeRecord[];
  readonly edges: readonly KnowledgeEdge[];
  readonly unavailable: readonly { readonly identity: string; readonly code: string }[];
  readonly admission: {
    readonly ok: boolean;
    readonly unavailableChecks: readonly string[];
    readonly scope: 'selected-records';
    readonly checks: 'not-evaluated';
  };
}
export interface KnowledgeOptions {
  readonly identities?: readonly string[];
  readonly expectedRevision?: string;
  readonly input?: InputOptions;
  readonly selection?: KnowledgeSelection | null;
  readonly workKind?: string;
  readonly workKindRequested?: boolean;
  readonly scopeComplete?: boolean;
}
const snapshots = new WeakSet<KnowledgeSnapshot>();
const nativeReaders = new WeakMap<Capture, EditorSnapshot>();
let lastNativeReader: { readonly revision: string; readonly reader: EditorSnapshot } | undefined;
export function sharedNativeReader(c: Capture): EditorSnapshot {
  const existing = nativeReaders.get(c);
  if (existing !== undefined) return existing;
  if (lastNativeReader?.revision === c.revision) {
    nativeReaders.set(c, lastNativeReader.reader);
    return lastNativeReader.reader;
  }
  const reader = new EditorSnapshot(nativeInput(c));
  nativeReaders.set(c, reader);
  lastNativeReader = { revision: c.revision, reader };
  return reader;
}
export function requireSnapshot(value: KnowledgeSnapshot): void {
  if (!snapshots.has(value)) fail('Captured knowledge snapshot required');
}
/** Reads only bound resources of admitted, selected authored records; no index or directory creation. */
export function captureKnowledge(root: string, options: KnowledgeOptions = {}): KnowledgeSnapshot {
  const selector = options.selection === undefined ? readKnowledgeSelection(root) : (options.selection ?? undefined);
  const selection = selector === undefined ? undefined : verifySelection(selector, true);
  if (options.workKind !== undefined && (typeof options.workKind !== 'string' || !options.workKind.trim()))
    fail('Invalid workKind selector');
  const deferIdentityCap = options.workKind !== undefined && selection === undefined;
  if (
    options.identities !== undefined &&
    (!Array.isArray(options.identities) ||
      (!deferIdentityCap && options.identities.length > LIMITS.captureRecords) ||
      options.identities.some((id) => typeof id !== 'string'))
  )
    fail('Invalid knowledge scope');
  const c = captureWorkspace(root, selection?.sourceId ?? 'workspace', options.input);
  const reader = sharedNativeReader(c);
  {
    if (options.expectedRevision !== undefined && reader.revision !== options.expectedRevision)
      fail('Native scope revision changed', 'IA-KB-SCOPE-STALE');
    const all = reader.records(),
      known = new Set(all.map((n) => n.identity)),
      scoped = options.identities && new Set(options.identities);
    const resolveWorkKindInScope = (selectorText: string): { readonly id: string; readonly within: string } => {
      const allSelectable = all.filter((n) => selectableKnowledgeRecord(n));
      const scopeComplete =
        scoped === undefined || (options.scopeComplete === true && allSelectable.every((n) => scoped.has(n.identity)));
      const resolveWithin = scopeComplete
        ? reader.resolveScope().token
        : reader.resolveScope({ identities: [...scoped!] }).token;
      let resolvedId: string;
      try {
        resolvedId = resolveWorkKindSeat(reader, resolveWithin, selectorText);
      } catch (error) {
        if (error instanceof RuntimeError) {
          if (error.message.includes('Invalid work kind') || error.message.includes('Work kind must be'))
            fail(error.message, 'IA-KB-INVALID');
          if (error.message.includes('invalid revision')) fail(error.message, 'IA-KB-UNAVAILABLE');
          fail('Work kind is not available in this scope', 'IA-KB-UNAVAILABLE');
        }
        throw error;
      }
      if (scoped !== undefined && !scoped.has(resolvedId))
        fail('Work kind is not available in this scope', 'IA-KB-UNAVAILABLE');
      return { id: resolvedId, within: resolveWithin };
    };

    let selectionOrigin: KnowledgeSelectionOrigin;
    let workKindIdentity: string | undefined;
    let workKindClosureWithin: string | undefined;
    let maturityById: ReadonlyMap<string, WorkMaturity> | undefined;
    let basisProvisionalById: ReadonlyMap<string, WorkBasisStanding> | undefined;
    let nodes: (typeof all)[number][];
    if (selection !== undefined) {
      // Tier 1: explicit .ia/knowledge.json or options.selection takes precedence, but an explicit --work-kind is
      // still validated so malformed or unknown selectors never pass silently.
      if (options.workKind !== undefined) {
        resolveWorkKindInScope(options.workKind);
      }
      selectionOrigin = 'knowledge-json';
      nodes = all.filter((n) => selectableKnowledgeRecord(n, selection) && (scoped?.has(n.identity) ?? true));
      if (selection.records.some((id) => !known.has(id))) fail('Knowledge selection contains unavailable records');
    } else if (options.workKind !== undefined) {
      // Tier 2: derive eligible records from the seated @work-kind strictly inside the caller's authorized scope.
      selectionOrigin = 'work-kind';
      const resolved = resolveWorkKindInScope(options.workKind);
      workKindIdentity = resolved.id;
      workKindClosureWithin = resolved.within;
      const wk = projectWorkKind(reader, workKindIdentity, resolved.within);
      if (wk === undefined) return fail('Work kind is not available in this scope', 'IA-KB-UNAVAILABLE');
      const derived = deriveWorkKindKnowledge(reader, resolved.within, wk, { includeRuntimeObservations: false });
      const derivedIds = new Set<string>([
        ...derived.items.map((item) => item.identity),
        wk.id,
        wk.ownerWorkspace,
        ...(derived.stewardIdentity === undefined ? [] : [derived.stewardIdentity]),
        ...(derived.bindingIdentity === undefined ? [] : [derived.bindingIdentity]),
        ...(derived.capabilityIdentity === undefined ? [] : [derived.capabilityIdentity]),
      ]);
      const maturities = new Map<string, WorkMaturity>();
      const basisMap = new Map<string, WorkBasisStanding>();
      for (const item of derived.items) {
        if (item.maturity !== undefined) maturities.set(item.identity, item.maturity);
        basisMap.set(item.identity, item.basisProvisional);
      }
      maturityById = maturities;
      basisProvisionalById = basisMap;
      nodes = all.filter(
        (n) => derivedIds.has(n.identity) && selectableKnowledgeRecord(n) && (scoped?.has(n.identity) ?? true),
      );
    } else {
      // Tier 3: unchanged workspace default when neither explicit selection nor workKind is supplied.
      selectionOrigin = 'workspace-default';
      nodes = all.filter((n) => selectableKnowledgeRecord(n) && (scoped?.has(n.identity) ?? true));
    }
    const nativePaths = new Set(nodes.map((n) => n.source.path));
    let total = c.sources.filter((s) => nativePaths.has(s.path)).reduce((sum, s) => sum + Buffer.byteLength(s.text), 0);
    if (nodes.length > LIMITS.captureRecords || nativePaths.size > LIMITS.captureFiles || total > LIMITS.captureBytes) {
      if (selectionOrigin === 'work-kind') {
        fail(
          `Work kind '${workKindIdentity}' derived selection exceeds capture budget (${nodes.length}/${LIMITS.captureRecords} records, ${nativePaths.size}/${LIMITS.captureFiles} files, ${total}/${LIMITS.captureBytes} bytes); narrow the work kind's knowledge declaration (or add .ia/knowledge.json, which overrides all work kinds in this workspace)`,
          'IA-KB-BUDGET-EXCEEDED',
        );
      }
      fail('Knowledge selection exceeds capture budget');
    }
    // One file can hold thousands of records: split and hash it once, not once per record.
    const sources = new Map<
      string,
      { readonly path: string; readonly lines: readonly string[]; readonly sha256: string }
    >();
    for (const s of c.sources)
      if (nativePaths.has(s.path) && !sources.has(s.path))
        sources.set(s.path, { path: s.path, lines: s.text.split('\n'), sha256: hash(s.text) });
    const files = new Map<string, Uint8Array>(),
      scope = reader.resolveScope({ identities: nodes.map((n) => n.identity) }).token;
    const selectedIds = new Set(nodes.map((n) => n.identity));
    // The installed sources are the capture's own, read with its budget: the installation is never read again here.
    const installedPaths = new Set(
      c.sources
        .map((source) => source.path)
        .filter(
          (path) => path.startsWith(`${INSTALL_PATHS.store}/`) || path.startsWith(`${INSTALL_PATHS.generations}/`),
        ),
    );
    const foundationNode = (node: (typeof all)[number]) =>
      node.placement.kind === 'floor' || installedPaths.has(node.source.path);
    // For work-kind selection, check reference closure against everything visible in the caller's authorized scope
    // (plus foundation nodes) so valid `keep-refs`, `supersedes`, or cross-word citations do not fail `ia kb check`,
    // while narrowed scopes remain strictly bounded to their visible identities.
    const closureScope =
      selectionOrigin === 'work-kind' && workKindClosureWithin !== undefined
        ? reader.resolveScope({
            identities: all
              .filter(
                (n) =>
                  selectedIds.has(n.identity) ||
                  foundationNode(n) ||
                  (scoped === undefined ? true : scoped.has(n.identity)),
              )
              .map((n) => n.identity),
          }).token
        : reader.resolveScope({
            identities: all.filter((n) => selectedIds.has(n.identity) || foundationNode(n)).map((n) => n.identity),
          }).token;
    const unavailable: { identity: string; code: string }[] = [],
      records: KnowledgeRecord[] = [],
      // Records bound to one document hold one string, however many of them there are.
      bodies = new Map<string, string>();
    for (const node of nodes) {
      const source = sources.get(node.source.path)!;
      const recordText = source.lines.slice(node.source.line - 1, node.source.endLine).join('\n');
      const closure = references(parse('#! ia 1.0\n' + recordText, node.source.path).ast).every((use) => {
        try {
          const resolved = reader.resolve(use.reference, { within: closureScope });
          if (!resolved.ok) return false;
          return (
            resolved.fragment === undefined ||
            readBody(reader, resolved.identity + '#' + resolved.fragment, {
              within: closureScope,
              read: () => fail('Reference fragments do not read documents'),
            }).ok
          );
        } catch {
          return false;
        }
      });
      if (!closure) unavailable.push({ identity: node.identity, code: 'IA-KB-REFERENCE-UNAVAILABLE' });
      let budgetExceeded: string | undefined;
      const result = readBody(reader, node.identity, {
        within: scope,
        read: (path) => {
          selectedPath(path);
          if (path.startsWith('.ia/') || (selection && !selection.resources.includes(path)))
            return fail('Body resource is outside selection');
          const prior = files.get(path);
          if (prior) return prior;
          if (nativePaths.size + files.size >= LIMITS.captureFiles) {
            if (selectionOrigin === 'work-kind') {
              budgetExceeded = `Work kind '${workKindIdentity}' derived selection exceeds capture file limit (${LIMITS.captureFiles} files including bound bodies); narrow the work kind's knowledge declaration (or add .ia/knowledge.json, which overrides all work kinds in this workspace)`;
              return fail(budgetExceeded, 'IA-KB-BUDGET-EXCEEDED');
            }
            return fail('Knowledge file limit exceeded');
          }
          const raw = readWorkspaceBytes(root, path, LIMITS.fileBytes);
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
          total += raw.length;
          if (total > LIMITS.captureBytes) {
            if (selectionOrigin === 'work-kind') {
              budgetExceeded = `Work kind '${workKindIdentity}' derived selection exceeds capture byte limit (${LIMITS.captureBytes} bytes including bound bodies); narrow the work kind's knowledge declaration (or add .ia/knowledge.json, which overrides all work kinds in this workspace)`;
              return fail(budgetExceeded, 'IA-KB-BUDGET-EXCEEDED');
            }
            return fail('Knowledge byte limit exceeded');
          }
          files.set(path, raw);
          return raw;
        },
      });
      if (budgetExceeded !== undefined) fail(budgetExceeded, 'IA-KB-BUDGET-EXCEEDED');
      if (!result.ok) {
        unavailable.push({ identity: node.identity, code: result.code });
        continue;
      }
      const body = bodies.get(result.body.digest) ?? result.body.body;
      bodies.set(result.body.digest, body);
      const maturity = maturityById?.get(node.identity);
      const basisProvisional = basisProvisionalById?.get(node.identity);
      records.push({
        identity: node.identity,
        word: node.discriminator,
        sourcePath: source.path,
        line: node.source.line,
        endLine: node.source.endLine,
        recordText,
        recordSha256: source.sha256,
        body,
        bodySha256: result.body.digest,
        bodyPath: result.body.path ?? null,
        certified: false,
        authority: 'inert',
        ...(maturity === undefined ? {} : { maturity }),
        ...(basisProvisional === undefined ? {} : { basisProvisional }),
      });
    }
    if (captureWorkspace(root, c.id, options.input).revision !== c.revision)
      fail('Native sources changed during capture', 'IA-KB-SNAPSHOT-CHANGED');
    for (const [path, bytes] of files)
      if (hash(readWorkspaceBytes(root, path, LIMITS.fileBytes)) !== hash(bytes))
        fail('Bound body changed during capture', 'IA-KB-SNAPSHOT-CHANGED');
    if (selection && options.identities === undefined && selection.resources.some((path) => !files.has(path)))
      fail('Unassociated or unavailable selected body resource');
    const edges = selectedEdges(
      reader,
      records.map((n) => n.identity),
    );
    // These records were admitted by the native reader. Whole-workspace checks
    // are not scoped knowledge results: even their absence can disclose excluded
    // records. Reference closure is reported separately above.
    const admission = {
      ok: true,
      unavailableChecks: [],
      scope: 'selected-records' as const,
      checks: 'not-evaluated' as const,
    };
    // Refusals expose selected records only; whole-workspace diagnostic paths are not copied to scoped responses.
    const base = {
      ...writeStamp('kb-snapshot', 'ia.kb.snapshot.v1'),
      sourceId: c.id,
      nativeGraphRevision: reader.revision,
      records,
      edges,
      unavailable,
    };
    // bodySha256 pins each body; omit derived maturity/basisProvisional standing from the snapshot digest so
    // non-work-kind citations remain byte-compatible with v3.8.1 / v3.13.1.
    const pinned = {
      ...base,
      ...(workKindIdentity === undefined ? {} : { workKind: workKindIdentity }),
      records: records.map(({ body: _body, maturity: _maturity, basisProvisional: _basis, ...record }) => record),
    };
    const value = frozen({
      ...base,
      selectionOrigin,
      ...(options.workKind === undefined && options.workKindRequested !== true
        ? {}
        : { workKindRequested: true as const }),
      ...(workKindIdentity === undefined ? {} : { workKind: workKindIdentity }),
      digest: digest(pinned),
      capture: c,
      admission,
    });
    snapshots.add(value);
    return value;
  }
}
