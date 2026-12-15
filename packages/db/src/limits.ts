import { DbError } from './errors.js';

/**
 * How much one read of a workspace's inputs lists and reads before it refuses (db SPEC, Source budget). Every source
 * tree a read walks draws on one budget: the workspace's own `.ia/src`, each tree `.ia/workspace.json` binds, each
 * selected package tree and the installed generation's sources.
 */
export interface SourceLimits {
  /** The `.ia` source files read, in all. */
  readonly files: number;
  /** The bytes of one source file. */
  readonly fileBytes: number;
  /** The bytes of every source file read, in all. */
  readonly totalBytes: number;
  /** The folder levels below a source tree's `.ia/src` that are listed; `.ia/src` itself is level 0. */
  readonly depth: number;
  /** The directory entries listed, in all, whatever they are. */
  readonly entries: number;
  /** The UTF-8 bytes of the workspace-relative paths of those entries, in all. */
  readonly pathBytes: number;
}
const MIB = 1024 * 1024;
/** The budget of every reader that names none: `ia validate`, the Door and every other host. */
export const SOURCE_LIMITS: SourceLimits = Object.freeze({
  files: 20_000,
  fileBytes: MIB,
  totalBytes: 64 * MIB,
  depth: 64,
  entries: 20_000,
  pathBytes: 4 * MIB,
});
/** The budget of interactive analysis, the editor's language server and the MCP door: a quarter of the bytes. */
export const ANALYSIS_LIMITS: SourceLimits = Object.freeze({ ...SOURCE_LIMITS, totalBytes: 16 * MIB });
/**
 * A cooperative stop for a read or an analysis, which an `AbortSignal` satisfies. It is checked between steps, so a
 * step already running finishes first; `throwIfAborted` throws the reason the read then fails with, unchanged.
 */
export interface AnalysisSignal {
  readonly aborted: boolean;
  throwIfAborted(): void;
}
const LIMIT_KEYS = Object.keys(SOURCE_LIMITS) as readonly (keyof SourceLimits)[];
/**
 * The limits `supplied` names over `SOURCE_LIMITS`, frozen. Each given value is a whole number from 0 to its default: a
 * reader may tighten the budget, never loosen it. Anything else is a TypeError, as a byte limit `readWorkspaceBytes`
 * cannot use is.
 */
export function sourceLimits(supplied: Partial<SourceLimits> | undefined): SourceLimits {
  if (supplied === undefined) return SOURCE_LIMITS;
  if (supplied === null || typeof supplied !== 'object' || Array.isArray(supplied))
    throw new TypeError('Source limits are an object of SOURCE_LIMITS keys');
  const limits: Record<keyof SourceLimits, number> = { ...SOURCE_LIMITS };
  for (const key of Object.keys(supplied)) {
    if (!(LIMIT_KEYS as readonly string[]).includes(key))
      throw new TypeError(`Unknown source limit '${key}'; known: ${LIMIT_KEYS.join(', ')}`);
    const name = key as keyof SourceLimits,
      value = supplied[name];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > SOURCE_LIMITS[name])
      throw new TypeError(
        `Source limit ${name} is a whole number from 0 to ${SOURCE_LIMITS[name]}: a reader may only tighten SOURCE_LIMITS`,
      );
    limits[name] = value;
  }
  return Object.freeze(limits);
}
/** A refusal of a source tree past its budget: IA-DB-SOURCE-UNAVAILABLE about `path`, with the remedy in its message. */
const refuse = (path: string, message: string): never => {
  throw new DbError('IA-DB-SOURCE-UNAVAILABLE', message, path);
};
/**
 * One read's draw on its limits. Every tree the read walks charges it: each folder before it is listed, each entry as
 * the listing streams it (before the listing is sorted), each source before it is opened, and each source's size, from
 * its opened descriptor, before a byte of it is read. Each of those steps first stops the read if its signal asks.
 */
export class SourceBudget {
  #files = 0;
  #bytes = 0;
  #entries = 0;
  #pathBytes = 0;
  constructor(
    readonly limits: SourceLimits,
    readonly signal?: AnalysisSignal,
  ) {}
  /** Whether the read was asked to stop: whatever it throws then is passed on unchanged, never refused as a db error. */
  get aborted(): boolean {
    return this.signal?.aborted === true;
  }
  /** Stops the read with its signal's own reason when it asks. */
  checkpoint(): void {
    this.signal?.throwIfAborted();
  }
  /** Before `folder`, `depth` levels below its tree's `.ia/src`, is listed. */
  folder(folder: string, depth: number): void {
    this.checkpoint();
    if (depth > this.limits.depth)
      refuse(
        folder,
        `Source folder is more than ${this.limits.depth} levels below .ia/src: ${folder}; flatten it or move it out of .ia/src`,
      );
  }
  /** Each entry at `path` that the listing of `folder` streams, whatever it is. */
  entry(folder: string, path: string): void {
    if (++this.#entries > this.limits.entries)
      refuse(
        folder,
        `Source folders list more than ${this.limits.entries} entries at ${folder}; move what is not IA source out of .ia/src`,
      );
    if ((this.#pathBytes += Buffer.byteLength(path, 'utf8')) > this.limits.pathBytes)
      refuse(
        folder,
        `Source folders list more than ${this.limits.pathBytes} bytes of path names at ${folder}; move what is not IA source out of .ia/src`,
      );
  }
  /** Each source at `path` before it is opened, or, for one read whole elsewhere, once it is read. */
  file(path: string): void {
    this.checkpoint();
    if (++this.#files > this.limits.files)
      refuse(
        path,
        `More than ${this.limits.files} source files at ${path}; remove sources or move them out of .ia/src`,
      );
  }
  /**
   * The size of the source at `path`, from its opened descriptor, before any byte of it is read. `split` is what to do
   * with one larger than a source may be: where the source can be split.
   */
  size(path: string, size: number | bigint, split = 'split it or move it out of .ia/src'): void {
    if (size > this.limits.fileBytes) refuse(path, `Source exceeds ${this.limits.fileBytes} bytes: ${path}; ${split}`);
    if ((this.#bytes += Number(size)) > this.limits.totalBytes)
      refuse(
        path,
        `Sources exceed ${this.limits.totalBytes} bytes in all at ${path}; ${
          this.limits.totalBytes < SOURCE_LIMITS.totalBytes
            ? `reduce the sources, or run ia validate, which reads up to ${SOURCE_LIMITS.totalBytes} bytes`
            : 'remove sources or move them out of .ia/src'
        }`,
      );
  }
}
