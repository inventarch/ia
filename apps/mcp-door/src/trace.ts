import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { iaHome } from '@inventarch/runtime/method';

const MAX_BYTES = 512 * 1024;
const KEEP = 200;

interface DoorTraceInput {
  readonly root: string;
  readonly operation: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly payload: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Opt-in consultation telemetry (`IA_TRACE_CONSULTATIONS=1`): appends a bounded JSONL summary of door consultations
 * under `<IA home>/traces/consultations.jsonl` (or `IA_TRACE_FILE`) so `@inventarch/mcp-app` can visualize live agent
 * consultations. Strictly best-effort: never mutates tool responses and never throws.
 */
export function emitDoorTrace(input: DoorTraceInput, env: NodeJS.ProcessEnv = process.env): void {
  if (env['IA_TRACE_CONSULTATIONS'] !== '1') return;
  try {
    const file = env['IA_TRACE_FILE']?.trim() || join(iaHome(env), 'traces', 'consultations.jsonl');
    const nodeRoles: Record<string, string> = {};
    const activeEdges: { from: string; to: string; label: string }[] = [];
    const gatedEdges: { from: string; to: string; label: string; reason?: string }[] = [];
    let seat: string | undefined;
    let shape: string | undefined;
    let phase: string | undefined;
    let primitive: string | undefined;
    let revision: string | undefined;
    let digest: string | undefined;
    let loaded = 0;
    let rules = 0;
    let appliesByWord = 0;
    let cells = 0;
    let omitted = 0;
    let pointers = 0;
    let frontier = 0;
    let tokensUsed: number | undefined;
    let tokensBudget: number | undefined;
    let summary = `${input.operation}`;

    const rootObj = isRecord(input.payload) ? input.payload : undefined;
    const res = rootObj && isRecord(rootObj['result']) ? rootObj['result'] : rootObj;

    if (input.operation === 'position' && isRecord(res) && isRecord(res['body'])) {
      const body = res['body'];
      if (typeof body['revision'] === 'string') revision = body['revision'];
      if (typeof res['digest'] === 'string') digest = res['digest'];
      if (isRecord(body['key'])) {
        if (typeof body['key']['shape'] === 'string') shape = body['key']['shape'];
        if (typeof body['key']['phase'] === 'string') phase = body['key']['phase'];
        if (typeof body['key']['primitive'] === 'string') primitive = body['key']['primitive'];
      }
      if (isRecord(body['seat']) && typeof body['seat']['identity'] === 'string') {
        seat = body['seat']['identity'];
        nodeRoles[seat] = 'seat';
      }
      if (Array.isArray(body['loaded'])) {
        loaded = body['loaded'].length;
        for (const item of body['loaded']) {
          if (isRecord(item) && typeof item['identity'] === 'string') {
            if (item['identity'] !== seat) nodeRoles[item['identity']] = item['hop'] === 0 ? 'seed' : 'loaded';
            if (isRecord(item['via']) && typeof item['via']['from'] === 'string') {
              activeEdges.push({
                from: item['via']['from'],
                to: item['identity'],
                label: String(item['via']['spelling'] ?? item['via']['field'] ?? item['via']['by'] ?? 'via'),
              });
            }
          }
        }
      }
      if (Array.isArray(body['rules'])) {
        rules = body['rules'].length;
        for (const item of body['rules']) {
          if (isRecord(item) && typeof item['identity'] === 'string') nodeRoles[item['identity']] = 'rule';
        }
      }
      if (Array.isArray(body['appliesByWord'])) {
        appliesByWord = body['appliesByWord'].length;
        for (const item of body['appliesByWord']) {
          if (isRecord(item) && typeof item['identity'] === 'string' && !nodeRoles[item['identity']])
            nodeRoles[item['identity']] = 'applies';
        }
      }
      if (Array.isArray(body['cells'])) cells = body['cells'].length;
      if (Array.isArray(body['omittedRules'])) {
        omitted = body['omittedRules'].length;
        for (const item of body['omittedRules']) {
          if (isRecord(item) && typeof item['identity'] === 'string' && !nodeRoles[item['identity']])
            nodeRoles[item['identity']] = 'omitted';
        }
      }
      if (Array.isArray(body['pointers'])) {
        pointers = body['pointers'].length;
        for (const item of body['pointers']) {
          if (isRecord(item) && typeof item['identity'] === 'string' && !nodeRoles[item['identity']])
            nodeRoles[item['identity']] = 'pointer';
        }
      }
      if (Array.isArray(body['frontier'])) {
        frontier = body['frontier'].reduce(
          (acc, entry) => acc + (isRecord(entry) && typeof entry['count'] === 'number' ? entry['count'] : 0),
          0,
        );
      }
      summary = `position(${shape ?? 'context'}/${phase ?? 'orient'}) → ${loaded} loaded, ${rules} rules, ${cells} cells`;
    } else if (input.operation === 'context' && isRecord(res)) {
      if (typeof res['revision'] === 'string') revision = res['revision'];
      if (isRecord(res['coordinate']) && isRecord(res['coordinate']['values'])) {
        const vals = res['coordinate']['values'];
        if (typeof vals['phase'] === 'string') phase = vals['phase'];
        if (typeof vals['primitive'] === 'string') primitive = vals['primitive'];
      }
      if (Array.isArray(res['included'])) {
        loaded = res['included'].length;
        for (const item of res['included']) {
          if (isRecord(item) && typeof item['identity'] === 'string') {
            nodeRoles[item['identity']] = item['severity'] === 'blocking' ? 'rule' : item['step'] === 1 || item['step'] === 2 ? 'cell' : 'loaded';
          }
        }
      }
      if (Array.isArray(res['omitted'])) {
        omitted = res['omitted'].length;
        for (const item of res['omitted']) {
          if (isRecord(item) && typeof item['address'] === 'string' && !nodeRoles[item['address']])
            nodeRoles[item['address']] = 'omitted';
        }
      }
      if (Array.isArray(res['followed'])) {
        for (const edge of res['followed']) {
          if (isRecord(edge) && typeof edge['from'] === 'string' && typeof edge['to'] === 'string') {
            activeEdges.push({ from: edge['from'], to: edge['to'], label: String(edge['predicate'] ?? 'edge') });
          }
        }
      }
      if (Array.isArray(res['gated'])) {
        for (const edge of res['gated']) {
          if (isRecord(edge) && typeof edge['from'] === 'string' && typeof edge['to'] === 'string') {
            gatedEdges.push({ from: edge['from'], to: edge['to'], label: String(edge['predicate'] ?? 'gated') });
          }
        }
      }
      if (isRecord(res['limits'])) {
        if (typeof res['limits']['tokensUsed'] === 'number') tokensUsed = res['limits']['tokensUsed'];
        if (typeof res['limits']['tokens'] === 'number') tokensBudget = res['limits']['tokens'];
      }
      summary = `context(${phase ?? '?'}/${primitive ?? '?'}) → ${loaded} included, ${omitted} omitted`;
    } else if (input.operation === 'traverse' && isRecord(res)) {
      if (Array.isArray(res['nodes'])) {
        loaded = res['nodes'].length;
        for (const item of res['nodes']) {
          if (isRecord(item) && typeof item['identity'] === 'string')
            nodeRoles[item['identity']] = item['depth'] === 0 ? 'seat' : 'loaded';
        }
      }
      if (Array.isArray(res['edges'])) {
        for (const edge of res['edges']) {
          if (isRecord(edge) && typeof edge['from'] === 'string' && typeof edge['to'] === 'string')
            activeEdges.push({ from: edge['from'], to: edge['to'], label: String(edge['predicate'] ?? 'edge') });
        }
      }
      summary = `traverse → ${loaded} nodes, ${activeEdges.length} edges`;
    } else if (input.operation === 'get' && isRecord(res) && typeof res['identity'] === 'string') {
      seat = res['identity'];
      nodeRoles[seat] = 'seat';
      loaded = 1;
      summary = `get(${seat})`;
    } else if (input.operation === 'read' && isRecord(res) && typeof res['identity'] === 'string') {
      seat = res['identity'];
      nodeRoles[seat] = 'seat';
      loaded = 1;
      summary = `read(${String(res['locator'] ?? seat)})`;
    } else if (input.operation === 'next' && isRecord(res) && typeof res['plan'] === 'string') {
      seat = res['plan'];
      nodeRoles[seat] = 'seat';
      if (Array.isArray(res['tasks'])) {
        loaded = res['tasks'].length;
        for (const task of res['tasks']) {
          if (isRecord(task) && typeof task['identity'] === 'string') nodeRoles[task['identity']] = 'loaded';
        }
      }
      summary = `next(${seat}) → ${loaded} tasks`;
    } else if (input.operation === 'search' && Array.isArray(res)) {
      loaded = res.length;
      for (const hit of res) {
        if (isRecord(hit) && typeof hit['identity'] === 'string') nodeRoles[hit['identity']] = 'loaded';
      }
      summary = `search("${String(input.args['text'] ?? '').slice(0, 40)}") → ${loaded} hits`;
    } else if (input.operation.startsWith('method:')) {
      summary = `${input.operation}(${String(input.args['key'] ?? input.args['lane'] ?? '')})`;
    }

    const event = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      source: 'mcp-door',
      operation: input.operation,
      root: input.root,
      ...(revision === undefined ? {} : { revision }),
      durationMs: Math.round(input.durationMs * 100) / 100,
      ok: input.ok,
      summary,
      params: input.args,
      ...(seat === undefined ? {} : { seat }),
      ...(shape === undefined ? {} : { shape }),
      ...(phase === undefined ? {} : { phase }),
      ...(primitive === undefined ? {} : { primitive }),
      ...(digest === undefined ? {} : { digest }),
      nodeRoles,
      activeEdges: activeEdges.slice(0, 200),
      gatedEdges: gatedEdges.slice(0, 100),
      counts: {
        loaded,
        rules,
        appliesByWord,
        cells,
        omitted,
        pointers,
        frontier,
        ...(tokensUsed === undefined ? {} : { tokensUsed }),
        ...(tokensBudget === undefined ? {} : { tokensBudget }),
      },
    };
    mkdirSync(dirname(file), { recursive: true });
    const line = JSON.stringify(event) + '\n';
    if (existsSync(file) && statSync(file).size + Buffer.byteLength(line, 'utf8') > MAX_BYTES) {
      const kept = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-KEEP);
      writeFileSync(file, kept.join('\n') + (kept.length > 0 ? '\n' : ''), 'utf8');
    }
    appendFileSync(file, line, 'utf8');
  } catch {
    // Strictly best-effort.
  }
}
