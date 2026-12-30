import { EditorSnapshot } from '@inventarch/db/editor';
import { parseLocator, readBody } from '@inventarch/runtime';
import { nativeInput } from './foundation.js';
import { closed, data, digest, fail, frozen, LIMITS } from './format.js';
import { requireSnapshot, sharedNativeReader } from './local.js';
import type { KnowledgeSnapshot } from './local.js';
import { isValidated } from './validate.js';
import type { validateContent } from './validate.js';
import { peekStamp, stampKeys, writeStamp } from './plain-format.js';
import type { Stamp } from './plain-format.js';
export interface KnowledgeCitation {
  readonly format: 'kb-citation' | 'ia.kb.citation.v1';
  readonly formatVersion?: 1;
  readonly kind: 'working-tree' | 'commit';
  readonly sourceId: string;
  readonly snapshot: string;
  readonly locator: string;
  readonly identity: string;
  readonly body: string;
  readonly commit?: string;
}
export function boundedResponse<T>(value: T): T {
  if (Buffer.byteLength(JSON.stringify(value)) > LIMITS.responseBytes)
    fail('Knowledge response exceeds 48 KiB; narrow the request', 'IA-KB-RESPONSE-LIMIT');
  return frozen(value);
}
export function openKnowledgeView(snapshot: KnowledgeSnapshot | ReturnType<typeof validateContent>) {
  const packaged = 'portable' in snapshot;
  if (packaged) {
    if (!isValidated(snapshot)) fail('Validated knowledge package required');
  } else requireSnapshot(snapshot);
  const sourceId = packaged ? snapshot.portable.provenance.sourceId : snapshot.sourceId;
  const pin = packaged ? snapshot.portable.digest : snapshot.digest;
  const commit = packaged ? snapshot.portable.provenance.commit : undefined;
  const selectionOrigin = packaged ? undefined : snapshot.selectionOrigin;
  const workKindRequested = packaged ? false : snapshot.workKindRequested === true;
  const workKind = packaged ? undefined : snapshot.workKind;
  const includeSelectionOrigin = workKindRequested || selectionOrigin === 'work-kind';
  const records = [...snapshot.records].sort((a, b) => (a.identity < b.identity ? -1 : 1));
  const identities = new Set(records.map((r) => r.identity));
  let ownedReader: EditorSnapshot | undefined, fragment: { readonly reader: EditorSnapshot; scope: string } | undefined;
  const fragmentReader = (): { readonly reader: EditorSnapshot; scope: string } => {
    if (fragment !== undefined) return fragment;
    const reader = packaged
      ? (ownedReader = new EditorSnapshot(nativeInput(snapshot.capture)))
      : sharedNativeReader(snapshot.capture);
    fragment = { reader, scope: reader.resolveScope({ identities: [...identities] }).token };
    return fragment;
  };
  const nativeGraphRevision = snapshot.nativeGraphRevision;
  const admission = {
    ok: snapshot.admission.ok,
    unavailableChecks: snapshot.admission.unavailableChecks,
    meaning: packaged
      ? 'structural-only; checks not evaluated are not passes'
      : 'selected admitted records only; workspace checks not evaluated',
    ...(!packaged ? { scope: snapshot.admission.scope, checks: snapshot.admission.checks } : {}),
  };
  let edges = snapshot.edges,
    unavailable = packaged ? [] : snapshot.unavailable;
  let active = true;
  const available = () => {
    if (!active) fail('Knowledge view is closed', 'IA-KB-SNAPSHOT-UNAVAILABLE');
  };
  const citation = (
    locator: string,
    identity: string,
    body: string,
    stamp: Stamp<'kb-citation', 'ia.kb.citation.v1'> = writeStamp('kb-citation', 'ia.kb.citation.v1'),
  ): KnowledgeCitation =>
    frozen({
      ...stamp,
      kind: packaged ? 'commit' : 'working-tree',
      sourceId,
      snapshot: pin,
      locator,
      identity,
      body,
      ...(commit === undefined ? {} : { commit }),
    });
  const read = (locator: string, stamp?: Stamp<'kb-citation', 'ia.kb.citation.v1'>) => {
    available();
    const parsed = typeof locator === 'string' ? parseLocator(locator) : undefined;
    if (!parsed || parsed.form === 'line' || !identities.has(parsed.identity))
      return fail('Knowledge not available in this scope', 'IA-KB-UNAVAILABLE');
    const record = records.find((r) => r.identity === parsed.identity)!;
    let body = record.body,
      bodyPin = record.bodySha256;
    if ('fragment' in parsed) {
      const held = fragmentReader();
      let result: ReturnType<typeof readBody>;
      try {
        result = readBody(held.reader, locator, {
          within: held.scope,
          read: () => fail('Native fragments read no document'),
        });
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'IA-DB-STALE') throw error;
        held.scope = held.reader.resolveScope({ identities: [...identities] }).token;
        result = readBody(held.reader, locator, {
          within: held.scope,
          read: () => fail('Native fragments read no document'),
        });
      }
      if (!result.ok) return fail('Knowledge fragment unavailable', 'IA-KB-UNAVAILABLE');
      body = result.body.body;
      bodyPin = result.body.digest;
    }
    const maturity = 'maturity' in record ? record.maturity : undefined;
    const basisProvisional = 'basisProvisional' in record ? record.basisProvisional : undefined;
    return boundedResponse({
      identity: record.identity,
      body,
      bodySha256: bodyPin,
      sourcePath: record.sourcePath,
      bodyPath: 'fragment' in parsed ? null : record.bodyPath,
      ...(includeSelectionOrigin && selectionOrigin !== undefined ? { selectionOrigin } : {}),
      ...(maturity === undefined ? {} : { maturity }),
      ...(basisProvisional === undefined ? {} : { basisProvisional }),
      certified: false,
      authority: 'inert',
      citation: citation(locator, record.identity, bodyPin, stamp),
    });
  };
  return {
    nativeGraphRevision,
    check() {
      available();
      return boundedResponse({
        ok: admission.ok && unavailable.length === 0,
        sourceId,
        snapshot: pin,
        records: records.length,
        ...(includeSelectionOrigin && selectionOrigin !== undefined ? { selectionOrigin } : {}),
        ...(workKind === undefined ? {} : { workKind }),
        unavailable,
        admission,
      });
    },
    read,
    resolveCitation(input: unknown) {
      available();
      const c = data<KnowledgeCitation>(input, 16 * 1024);
      // A citation issued before formats stopped carrying a version is checked as written, under its own literal.
      const stamp = peekStamp(c, 'kb-citation', ['ia.kb.citation.v1']);
      closed(
        c,
        commit === undefined
          ? [...stampKeys(stamp), 'kind', 'sourceId', 'snapshot', 'locator', 'identity', 'body']
          : [...stampKeys(stamp), 'kind', 'sourceId', 'snapshot', 'locator', 'identity', 'body', 'commit'],
      );
      if (
        stamp === undefined ||
        c.snapshot !== pin ||
        c.sourceId !== sourceId ||
        c.kind !== (packaged ? 'commit' : 'working-tree') ||
        c.commit !== commit
      )
        return fail(
          'Pinned knowledge snapshot unavailable; pass the matching --work-kind (or omit it if the citation was read without --work-kind) or read the identity again for a current citation',
          'IA-KB-SNAPSHOT-UNAVAILABLE',
        );
      const result = read(c.locator, stamp);
      if (digest(c) !== digest(result.citation))
        return fail(
          'Pinned knowledge snapshot unavailable; pass the matching --work-kind (or omit it if the citation was read without --work-kind) or read the identity again for a current citation',
          'IA-KB-SNAPSHOT-UNAVAILABLE',
        );
      return result;
    },
    /** `envelope` wraps the value as its transport sends it, so truncation counts the complete response. */
    search(query: string, limit: number = LIMITS.results, envelope: (value: unknown) => unknown = (value) => value) {
      available();
      if (
        typeof query !== 'string' ||
        !query.trim() ||
        query.length > LIMITS.query ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > LIMITS.results
      )
        fail('Invalid query or result limit');
      const term = query.toLowerCase();
      const hits = records.filter((r) => (r.body + '\n' + r.recordText).toLowerCase().includes(term));
      const results = hits.slice(0, limit).map((r) => {
        const text = r.body.toLowerCase().includes(term) ? r.body : r.recordText,
          at = text.toLowerCase().indexOf(term),
          start = Math.max(0, at - 80);
        const maturity = 'maturity' in r ? r.maturity : undefined;
        const basisProvisional = 'basisProvisional' in r ? r.basisProvisional : undefined;
        return {
          identity: r.identity,
          excerpt: text.slice(start, start + 240),
          ...(maturity === undefined ? {} : { maturity }),
          ...(basisProvisional === undefined ? {} : { basisProvisional }),
          citation: citation(r.identity, r.identity, r.bodySha256),
        };
      });
      const result = {
        sourceId,
        snapshot: pin,
        ...(includeSelectionOrigin && selectionOrigin !== undefined ? { selectionOrigin } : {}),
        results,
        truncated: hits.length > results.length,
        incomplete: unavailable.length > 0,
      };
      while (Buffer.byteLength(JSON.stringify(envelope(result))) > LIMITS.responseBytes && results.length) {
        results.pop();
        result.truncated = true;
      }
      return boundedResponse(result);
    },
    traverse(identity: string, steps: number = LIMITS.steps) {
      available();
      if (!identities.has(identity)) return fail('Knowledge not available in this scope', 'IA-KB-UNAVAILABLE');
      if (!Number.isSafeInteger(steps) || steps < 1 || steps > LIMITS.steps) fail('Invalid traversal limit');
      const seen = new Set([identity]),
        queue = [identity],
        selected: (typeof edges)[number][] = [];
      let truncated = false;
      while (queue.length) {
        const from = queue.shift()!;
        for (const edge of edges.filter((e) => e.from === from && identities.has(e.to))) {
          if (selected.length >= steps) {
            truncated = true;
            break;
          }
          selected.push(edge);
          if (!seen.has(edge.to)) {
            seen.add(edge.to);
            queue.push(edge.to);
          }
        }
        if (truncated) break;
      }
      return boundedResponse({
        sourceId,
        snapshot: pin,
        ...(includeSelectionOrigin && selectionOrigin !== undefined ? { selectionOrigin } : {}),
        identities: [...seen],
        edges: selected,
        truncated,
      });
    },
    close() {
      if (active) {
        active = false;
        ownedReader?.close();
        ownedReader = undefined;
        fragment = undefined;
        records.length = 0;
        identities.clear();
        edges = [];
        unavailable = [];
      }
    },
  };
}
