import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { applyInstallation, cacheArchive, planInstallation } from '@inventarch/distribution/install';
import { ANALYSIS_LIMITS } from '@inventarch/runtime';
import {
  CLAIM_PATH_LIMIT,
  ENTRIES,
  MethodError,
  canonical,
  checkRoot,
  iaHome,
  laneCatalogue,
  lockOnBase,
  workspaceKits,
  methodRefusal,
  openSession,
  projectOf,
  readRegistry,
  RESTORE_NEEDED,
  sessionRestore,
  readDescriptor,
  realWorkspaceRoot,
  resolveMethod,
  resolveRegistered,
  sameWorkspace,
  selectKitBase,
  sessionClaim,
  sessionClient,
} from '@inventarch/runtime/method';
import type {
  BasePin,
  Kit,
  KitBaseLock,
  KitRestore,
  KitSources,
  LockedKit,
  SessionClient,
} from '@inventarch/runtime/method';

/**
 * The door's method tools: `ia_session`, `ia_catalogue` and `ia_method`. They take structured input only; `subject`
 * is never read as a request and is stored only as its hash. Each acts at the door's launch root or at a root the
 * IA home's workspace registry lists, and only after that workspace's mandates admit the read (Observation). Kits are
 * read from the bundled folder (`--kits`, else `IA_KITS_DIR`) and then the IA home's `kits/`; at a workspace whose lock
 * installs kits from an npm package of kits (contract C7b), from its store too, as ordinary installed releases. A
 * session at a workspace whose store lacks them, a fresh clone, says to run `ia restore`. A kit's read root is restored
 * in process with one of the language bases this package carries (`restoreKit`); nothing spawns the CLI.
 */
export interface MethodHost {
  /** The door's launch root. */
  readonly root: string;
  /** The bundled kit folder, `--kits` or `IA_KITS_DIR`. */
  readonly kits?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The parent of the per-user kit read-root cache; `<IA home>/kit-roots-v1` by default. */
  readonly cache?: string;
}
export type MethodOperation = 'method:session' | 'method:catalogue' | 'method:method';
type Result = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly value: unknown };

const BASES_URL = new URL('../assets/bases.json', import.meta.url);
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY = /^([a-z]+)\.([a-z][a-z0-9-]*|\*)$/;
const text = { type: 'string' };
const schema = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const rootProperty = {
  ...text,
  maxLength: 4096,
  description: "An absolute workspace root: the door's launch root or one the IA home's workspace registry lists.",
};

export const METHOD_TOOLS = [
  {
    name: 'ia_session',
    operation: 'method:session',
    description:
      'Start an IA session: returns its id, the workspace, the kits found (bundled or home), the three lanes, the current task pin and a briefing of at most 2,500 characters, and appends a line to the public session log under the IA home. To keep the session logs within their storage budget, it removes the oldest logs not written in the last 24 hours. A claim is advisory and never fenced.',
    inputSchema: schema({
      root: rootProperty,
      parent: { ...text, maxLength: 128, description: 'The id of the session that started this one.' },
      claim: schema(
        {
          path: {
            ...text,
            maxLength: CLAIM_PATH_LIMIT,
            description: 'A workspace-relative path the session means to work in.',
          },
          mode: { enum: ['read', 'write'] },
        },
        ['path', 'mode'],
      ),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'ia_catalogue',
    operation: 'method:catalogue',
    description:
      "List one lane's activities: each item's key, display name, kit, version, capability, profile, one-line description and state (bound, conflict or installed). Map the request to one key and pass it to ia_method; no free text is read.",
    inputSchema: schema(
      {
        lane: { enum: [...ENTRIES] },
        word: { ...text, maxLength: 64, description: 'Keep only the activity of this name, such as decision.' },
        phase: { enum: ['orient', 'plan', 'act', 'learn'] },
        root: rootProperty,
      },
      ['lane'],
    ),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'ia_method',
    operation: 'method:method',
    description:
      "Resolve one activity key (from ia_catalogue) to its method packet: the bound kit's capability, its instructions, references, role brief, required checks and digest, exactly as the ia plugin's resolver prints it. With task, the task pin is written under the IA home with the subject's hash, never its text.",
    inputSchema: schema(
      {
        key: { ...text, maxLength: 96, description: '<lane>.<activity>, such as work.brainstorm.' },
        root: rootProperty,
        subject: {
          ...text,
          maxLength: 4096,
          description: 'What the task is about; stored and returned only as its sha256.',
        },
        task: { ...text, maxLength: 128, description: 'A task slug: pins the resolution under that task.' },
        packetContract: {
          type: 'integer',
          enum: [1, 3],
          description:
            'Defaults to 1, which refuses unresolved rule activation. Request 3 only if this receiver understands conditional references.',
        },
      },
      ['key'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
] as const;

/** The language bases this package carries, oldest first (`assets/bases.json`, written by `language-base:generate`). */
function carriedBases(): BasePin[] {
  try {
    const bases = JSON.parse(readFileSync(BASES_URL, 'utf8')) as unknown;
    if (Array.isArray(bases) && bases.length > 0) return bases as BasePin[];
  } catch {
    // reported below
  }
  throw new MethodError('this door carries no language base; reinstall @inventarch/mcp-door', 'IA-CORE-CLI-MISSING');
}
const lockPath = (dir: string): string => join(dir, '.ia', 'distributions.lock.json');
/** A folder's `.ia/distributions.lock.json`, or `{}` when it has none (the rule then refuses: no language row). */
function readLockFile(dir: string): unknown {
  try {
    return JSON.parse(readFileSync(lockPath(dir), 'utf8')) as unknown;
  } catch {
    return {};
  }
}
/** The language range a kit's `.ia/release.json` declares, or undefined when it declares none. */
function declaredRange(dir: string, id: string): string | undefined {
  if (!existsSync(join(dir, '.ia', 'release.json'))) return undefined;
  const dependencies = readDescriptor(dir)['dependencies'];
  const row = Array.isArray(dependencies)
    ? (dependencies as { id?: unknown; range?: unknown }[]).find((dependency) => dependency?.id === id)
    : undefined;
  return typeof row?.range === 'string' ? row.range : undefined;
}
/**
 * Restores a kit's read root in process. `select` chooses among the language bases this package carries: the kit's
 * locked archive when carried, else the newest when the kit's range admits it (runtime `selectKitBase`). `apply` caches
 * that archive in the read root, moves only the read root's language lock row to it (runtime `lockOnBase`: another
 * archive, or the same archive under a stale label), then plans and installs it. The kit's own folder is never written.
 */
export const restoreKit: KitRestore = {
  select(kit) {
    const carried = carriedBases();
    const lock = readLockFile(kit.dir) as KitBaseLock;
    return selectKitBase(
      lock,
      declaredRange(kit.dir, carried.at(-1)!.id),
      carried,
      `${kit.id} ${kit.latest?.version ?? kit.version}`,
    );
  },
  apply(root, _kit, base) {
    cacheArchive(root, readFileSync(new URL(`../assets/base/${base.archive}.ia.tgz`, import.meta.url)), base.archive);
    // A compatible base moves the row; an exact one whose label disagrees with its archive gets the archive's own label.
    // The read-root check (runtime `kitReadRoot`) expects exactly this lock.
    const locked = readLockFile(root);
    const lock = lockOnBase(locked, base);
    if (canonical(lock) !== canonical(locked)) writeFileSync(lockPath(root), JSON.stringify(lock) + '\n');
    applyInstallation(planInstallation(root, lock, 'restore'));
  },
};

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
function usage(message: string): never {
  throw new MethodError(message, 'IA-CORE-USAGE');
}
function optional(args: Record<string, unknown>, name: string, limit: number): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > limit)
    usage(`${name} must be a string of 1 to ${limit} characters`);
  return value;
}
function only(args: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) if (!allowed.includes(key)) usage(`unknown argument ${key}`);
}

export class MethodTools {
  readonly #host: MethodHost;
  /** The session logs this door writes for its one client, counted against the client budget (runtime `SESSION_RETENTION`). */
  readonly #client: SessionClient = sessionClient();
  constructor(host: MethodHost) {
    this.#host = host;
  }
  get #env(): NodeJS.ProcessEnv {
    return this.#host.env ?? process.env;
  }
  get #home(): string {
    return iaHome(this.#env);
  }
  get #sources(): KitSources {
    const env = this.#env;
    const bundled = this.#host.kits ?? env['IA_KITS_DIR'];
    const home = env['IA_CORE_NO_HOME_KITS'] === '1' ? null : join(this.#home, 'kits');
    return { ...(bundled ? { bundled: resolve(bundled) } : {}), home };
  }
  /**
   * The real path of the root a call names: the launch root, or a registered one, matched by the directory on disk, once
   * its mandates admit the read. The spelling the call used goes no further. With `restorable`, a workspace whose
   * installation needs restoring (a fresh clone of a committed lock) opens with no workspace and says so.
   */
  #root(
    value: string | undefined,
    restorable = false,
  ): { readonly root: string; readonly workspace: string | null; readonly unrestored?: string } {
    let root: string;
    if (value !== undefined) {
      if (!isAbsolute(value)) usage(`root must be an absolute path: ${value}`);
      root = resolveRegistered(this.#home, this.#host.root, value);
    } else
      try {
        root = realWorkspaceRoot(this.#host.root);
      } catch (error) {
        // A door launched at a folder that is not there still answers, with no workspace. One that holds a workspace but
        // has no readable real path refuses: its mandates would otherwise go unread.
        root = resolve(this.#host.root);
        if (existsSync(join(root, '.ia', 'src'))) throw error;
        return { root, workspace: null };
      }
    if (!existsSync(join(root, '.ia', 'src'))) return { root, workspace: null };
    try {
      return { root, workspace: checkRoot(root, 'read', { limits: ANALYSIS_LIMITS }).workspace };
    } catch (error) {
      const reason = (error as { reason?: unknown } | null)?.reason;
      if (!restorable || (reason !== 'restore-required' && reason !== 'lock-drift')) throw error;
      return { root, workspace: null, unrestored: (error as Error).message };
    }
  }
  /** The folder names of the spellings that reached `root`, which an earlier door named the project of its pins by. */
  #formerProjects(root: string, requested: string | undefined): string[] {
    if (requested === undefined) return [projectOf(this.#host.root)];
    const listed = [this.#host.root, ...readRegistry(this.#home).workspaces.map((row) => row.root)];
    const matched = listed.find((spelling) => sameWorkspace(spelling, root));
    return [requested, matched ?? root].map(projectOf);
  }
  /** The kits at a root: a workspace's include those its lock installs from a package, and those its store lacks. */
  #kits(root: string): { readonly kits: Kit[]; readonly missing: readonly LockedKit[] } {
    return workspaceKits(this.#sources, existsSync(join(root, '.ia', 'src')) ? root : null, this.#env);
  }
  call(operation: MethodOperation, input: unknown): Result {
    try {
      const args = object(input);
      if (operation === 'method:session') return { ok: true, value: this.#session(args) };
      if (operation === 'method:catalogue') return { ok: true, value: this.#catalogue(args) };
      return { ok: true, value: this.#method(args) };
    } catch (error) {
      return { ok: false, value: methodRefusal(error) };
    }
  }
  #session(args: Record<string, unknown>): unknown {
    only(args, ['root', 'parent', 'claim']);
    const parent = optional(args, 'parent', 128);
    const given = args['claim'] === undefined ? undefined : object(args['claim']);
    if (given !== undefined) only(given, ['path', 'mode']);
    // Checked as the runtime writer checks it, before the root: a claim the schema refuses never reaches a session.
    const claim = given === undefined ? undefined : sessionClaim(given);
    const { root, workspace, unrestored } = this.#root(optional(args, 'root', 4096), true);
    const { kits, missing } = this.#kits(root);
    const restore =
      unrestored === undefined
        ? undefined
        : (sessionRestore(missing) ?? {
            kits: [],
            message: `This workspace's installation is not restored (${unrestored}): ${RESTORE_NEEDED} in this workspace.`,
          });
    return openSession(this.#home, {
      root,
      workspace,
      kits,
      missing,
      client: this.#client,
      ...(restore === undefined ? {} : { restore }),
      ...(parent === undefined ? {} : { parent }),
      ...(claim === undefined ? {} : { claim }),
    });
  }
  #catalogue(args: Record<string, unknown>): unknown {
    only(args, ['lane', 'word', 'phase', 'root']);
    const lane = optional(args, 'lane', 16) ?? usage('lane is required');
    const word = optional(args, 'word', 64);
    const phase = optional(args, 'phase', 16);
    if (word !== undefined && !/^[a-z][a-z0-9-]*$/.test(word)) usage('word must be a lowercase word');
    if (phase !== undefined && !['orient', 'plan', 'act', 'learn'].includes(phase))
      usage('phase must be orient, plan, act or learn');
    const { root } = this.#root(optional(args, 'root', 4096));
    return laneCatalogue(
      { lane, ...(word === undefined ? {} : { word }), ...(phase === undefined ? {} : { phase }) },
      { root: existsSync(join(root, '.ia', 'src')) ? root : null, kits: this.#kits(root).kits },
    );
  }
  #method(args: Record<string, unknown>): unknown {
    only(args, ['key', 'root', 'subject', 'task', 'packetContract']);
    const key = optional(args, 'key', 96) ?? usage('key is required');
    const matched = KEY.exec(key) ?? usage(`key must be <lane>.<activity>: ${key}`);
    const task = optional(args, 'task', 128);
    if (task !== undefined && !SLUG.test(task)) usage(`task must be a slug: ${task}`);
    const subject = optional(args, 'subject', 4096);
    const packetContract = args['packetContract'];
    if (packetContract !== undefined && packetContract !== 1 && packetContract !== 3)
      return usage('packetContract must be 1 or 3');
    const requested = optional(args, 'root', 4096);
    const { root } = this.#root(requested);
    return resolveMethod(
      {
        entry: matched[1]!,
        activity: matched[2]!,
        ...(packetContract === undefined ? {} : { packetContract }),
        root,
        workspace: 'exact',
        host: 'mcp-door',
        ...(subject === undefined
          ? {}
          : { subject: `sha256:${createHash('sha256').update(subject, 'utf8').digest('hex')}` }),
        ...(task === undefined ? {} : { task, legacyProjects: this.#formerProjects(root, requested) }),
      },
      {
        kits: this.#sources,
        restore: restoreKit,
        env: this.#env,
        ...(this.#host.cache === undefined ? {} : { cache: this.#host.cache }),
        limits: ANALYSIS_LIMITS,
      },
    );
  }
}
