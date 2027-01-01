import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { iaHome } from '@inventarch/runtime/method';
import type { ConsultationEvent } from './types.js';

const MAX_MEMORY = 150;
const MAX_FILE_BYTES = 512 * 1024;
const KEEP_ON_ROTATE = 200;

export function traceFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['IA_TRACE_FILE'];
  if (override && override.trim().length > 0) return override.trim();
  return join(iaHome(env), 'traces', 'consultations.jsonl');
}

export class ConsultationStore {
  readonly #memory: ConsultationEvent[] = [];
  readonly #filePath: string;
  readonly #persist: boolean;

  constructor(options: { readonly filePath?: string; readonly persist?: boolean; readonly env?: NodeJS.ProcessEnv } = {}) {
    this.#filePath = options.filePath ?? traceFilePath(options.env);
    this.#persist = options.persist ?? true;
  }

  get filePath(): string {
    return this.#filePath;
  }

  record(input: Omit<ConsultationEvent, 'id' | 'timestamp'> & { readonly id?: string; readonly timestamp?: string }): ConsultationEvent {
    const event: ConsultationEvent = {
      ...input,
      id: input.id ?? randomUUID(),
      timestamp: input.timestamp ?? new Date().toISOString(),
    };
    this.#memory.unshift(event);
    if (this.#memory.length > MAX_MEMORY) this.#memory.length = MAX_MEMORY;
    if (this.#persist) this.#append(event);
    return event;
  }

  list(options: { readonly root?: string; readonly limit?: number } = {}): readonly ConsultationEvent[] {
    const limit = Math.max(1, Math.min(options.limit ?? 60, 200));
    const merged = new Map<string, ConsultationEvent>();
    for (const item of this.#readFile()) merged.set(item.id, item);
    for (const item of this.#memory) merged.set(item.id, item);
    const normalize = (p: string) => p.replaceAll('\\', '/').toLowerCase();
    const target = options.root ? normalize(options.root) : undefined;
    return [...merged.values()]
      .filter((event) => target === undefined || normalize(event.root) === target)
      .sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0))
      .slice(0, limit);
  }

  #append(event: ConsultationEvent): void {
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      // Store compact form on disk (omit verbose stage arrays if very large)
      const serialized = JSON.stringify(event) + '\n';
      if (existsSync(this.#filePath)) {
        const size = statSync(this.#filePath).size;
        if (size + Buffer.byteLength(serialized, 'utf8') > MAX_FILE_BYTES) {
          const retained = this.#readFile().slice(-KEEP_ON_ROTATE);
          writeFileSync(
            this.#filePath,
            retained.map((item) => JSON.stringify(item)).join('\n') + (retained.length > 0 ? '\n' : ''),
            'utf8',
          );
        }
      }
      appendFileSync(this.#filePath, serialized, 'utf8');
    } catch {
      // Telemetry is strictly best-effort and must never disrupt reads or tool calls.
    }
  }

  #readFile(): ConsultationEvent[] {
    try {
      if (!existsSync(this.#filePath)) return [];
      const raw = readFileSync(this.#filePath, 'utf8');
      const items: ConsultationEvent[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Partial<ConsultationEvent>;
          if (typeof parsed.id === 'string' && typeof parsed.timestamp === 'string' && typeof parsed.operation === 'string') {
            items.push(parsed as ConsultationEvent);
          }
        } catch {
          // Ignore malformed line
        }
      }
      return items;
    } catch {
      return [];
    }
  }
}
