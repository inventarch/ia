/**
 * consumer-cli-contract §1.2's optional first step: with `IA_ALLOW_HANDOFF=1`, a command typed into another `ia` runs
 * on the `@inventarch/cli` the workspace pins and has installed. Deciding reads only directories, `package.json` files
 * and a `pnpm-workspace.yaml`, and asks git once whether the copy is committed; nothing is parsed yet, so an argument
 * the workspace's copy accepts and this copy does not still reaches it. The tokens are not parsed either: a value
 * spelled like `--user` or `--root` (`--search --user`) routes as the flag, and this copy answers, as it does for any
 * typed command it cannot place.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sameFile } from '@inventarch/db/internal/paths';
import { discoverRoot, iaHomeOf } from './discovery.js';
import type { WorkspaceTrustEvaluation } from './handoff-trust.js';
import { evaluateWorkspaceTrust, findTrustedWorkspace, matchesTrustedCopy } from './handoff-trust.js';
import { resolveWorkspaceCli } from './local-cli.js';
import type { LocalCli } from './local-cli.js';
import { findProgram, programEnv, programHome, withoutGitRouting } from './program.js';

/** Set only by the copy that hands off, to its package root's real path; any non-empty value stops a second hand-off. */
export const HANDOFF_FROM = 'IA_HANDOFF_FROM';
/** `1` explicitly trusts the workspace's installed CLI for hand-off and console execution. */
export const ALLOW_HANDOFF = 'IA_ALLOW_HANDOFF';
/** `1` turns hand-off off: this copy answers. */
export const NO_HANDOFF = 'IA_NO_HANDOFF';

/** The tokens before `--`, where an option is still an option. */
const options = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf('--');
  return end === -1 ? argv : argv.slice(0, end);
};

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Whether a `.git` directory or file exists at `dir` or any parent: a work tree git was, or would have been, asked about. */
function insideWorkTree(dir: string): boolean {
  let current = real(dir);
  for (;;) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** git ran and exited non-zero: no answer about the copy (a bad config, an unsafe directory, a locked index, or no repository). */
export const EXITED = 'exited';
/** `true` or `false` when git answered, `EXITED` when it ran and failed, `null` when it timed out, was killed or was not found. */
export type GitAnswer = boolean | typeof EXITED | null;

/**
 * What git says about the installed copy at `packageRoot`: whether it tracks any file of it, or no answer: `EXITED`
 * when it ran and exited non-zero, `null` when it was stopped by its timeout, was killed, could not start or is not on
 * the path. Only an exit of 0 is an answer. git is found as program.ts finds it and runs without the caller's `GIT_*`
 * routing variables.
 */
function askGit(packageRoot: string): GitAnswer {
  const git = findProgram('git', process.env);
  if (git === null) return null;
  const result = spawnSync(git, ['--no-optional-locks', '-C', packageRoot, 'ls-files', '--', '.'], {
    cwd: programHome(),
    env: programEnv(withoutGitRouting(process.env)),
    encoding: 'utf8',
    timeout: 2000,
    windowsHide: true,
  });
  if (result.error !== undefined || result.status === null) return null;
  if (result.status !== 0) return EXITED;
  return result.stdout.trim() !== '';
}

/**
 * Whether the installed copy at `packageRoot` is the repository's: git tracks a file of it, or git could not say and a
 * `.git` exists at or above it. A copy committed to the repository is the repository's code, not an install the user
 * ran, so a typed command never runs it. Asked only when a hand-off is about to happen. When git exits non-zero, is
 * stopped by its timeout or cannot be started, the answer is the work tree's: inside one the copy is refused, so a git
 * that cannot answer never lets a repository's copy run. Only without git and without any `.git` above, or outside
 * every repository (git answers non-zero and no `.git` is above), is nothing tracked.
 */
export function committed(packageRoot: string): boolean {
  const answer = askGit(packageRoot);
  return typeof answer === 'boolean' ? answer : insideWorkTree(packageRoot);
}

/** The variables that move git's repository or index away from the one found up from the copy's directory. */
const GIT_LOCATION = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES'];

/** A file's identity on disk: device, inode, size and times, or `-` when it is absent. Any change reads as another file. */
const identity = (path: string): string => {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return '-';
  }
};

/**
 * The index git reads for `dir`: the first `.git` up from it that git would take (a directory with `HEAD`, or a file
 * naming its `gitdir:` as a linked worktree or submodule has), or null outside a repository.
 */
function gitIndexOf(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    const dotGit = join(at, '.git');
    // Read the file form first and let the read itself say what is there: a directory or nothing throws, so no
    // separate check can go stale before the read.
    let text: string | null = null;
    try {
      text = readFileSync(dotGit, 'utf8');
    } catch {
      // A directory, nothing there, or not readable.
    }
    if (text !== null) {
      const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
      if (gitdir !== undefined) return join(resolve(at, gitdir), 'index');
    } else if (existsSync(join(dotGit, 'HEAD'))) {
      return join(dotGit, 'index');
    }
    if (dirname(at) === at) return null;
  }
}

/**
 * What git's answer about the copy at `packageRoot` depends on, as the disk shows it: the copy's real path, its
 * `package.json`, and the index of the repository git finds from it. `git ls-files` reads only that index, so the answer
 * cannot change while all three stay the same: committing or adding the copy rewrites the index, and a copy moved into the
 * path (or a link pointed elsewhere) changes the path or the manifest. Null while a GIT_ variable chooses the repository.
 */
function copyState(packageRoot: string, env: Readonly<Record<string, string | undefined>>): string | null {
  if (GIT_LOCATION.some((name) => env[name] !== undefined)) return null;
  const at = real(packageRoot);
  const index = gitIndexOf(at);
  return [at, identity(join(at, 'package.json')), index ?? '-', index === null ? '-' : identity(index)].join('\0');
}

/**
 * `committed`, remembered per copy for as long as the returned function lives. The console makes one for its life, so
 * the synchronous git call (2 s timeout) is made once per copy rather than at every load and every step. An answer is
 * kept only with the disk state it was given for (`copyState`: a few `stat` calls per ask): once the copy is replaced at
 * its path or the repository's index changes, git is asked again, so a committed copy never runs on an answer about
 * another copy or an older index. Only an answer git gave (an exit of 0) is remembered: a question it could not answer
 * (a non-zero exit, a timeout, a kill, or no git on the path) reads as `committed` reads it this time, from the work
 * tree, and is asked again next time. One exception: a non-zero exit for a copy with no `.git` at or above it is
 * remembered as not committed, since git exits that way outside every repository, nothing there can be tracked, and a
 * repository appearing changes the state. Nothing is remembered while a GIT_ variable chooses the repository. The memo only
 * saves asking; which copy runs is still decided from the disk each time (`runnableCopy`).
 */
export function rememberCommitted(
  ask: (packageRoot: string) => GitAnswer = askGit,
  env: Readonly<Record<string, string | undefined>> = process.env,
): (packageRoot: string) => boolean {
  const known = new Map<string, { readonly state: string; readonly answer: boolean }>();
  return (packageRoot) => {
    // Read before asking, so a change while git answers is seen as a change next time rather than kept.
    const state = copyState(packageRoot, env);
    const remembered = known.get(packageRoot);
    if (state !== null && remembered?.state === state) return remembered.answer;
    let answer = ask(packageRoot);
    // Outside every repository git exits non-zero each time: that is "not committed" for as long as no repository
    // appears (it would change the state's index part). Any other exit may be mended by what the state does not show.
    if (answer === EXITED && state !== null && state.split('\0')[2] === '-' && !insideWorkTree(packageRoot)) {
      answer = false;
    }
    if (typeof answer !== 'boolean' || state === null) {
      known.delete(packageRoot);
      return typeof answer === 'boolean' ? answer : insideWorkTree(packageRoot);
    }
    known.set(packageRoot, { state, answer });
    return answer;
  };
}

const ROOT = '--root=';
/** The first `--root` before `--`, when it names a workspace; without one, the workspace discovered from `cwd`. */
export function rootFromArgv(argv: readonly string[], cwd: string, iaHome: string | undefined): string | undefined {
  const tokens = options(argv);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const value = token === '--root' ? tokens[index + 1] : token.startsWith(ROOT) ? token.slice(ROOT.length) : null;
    if (value === null) continue;
    if (value === undefined || value === '') return undefined;
    // At its real path, as the command opens it (consumer.ts): a root reached through a link takes the CLI its real
    // parents pin, which is the workspace the command then acts on.
    const root = real(resolve(cwd, value));
    // As discovery does (discovery.ts), a directory whose `.ia` is the IA home is never a workspace.
    const home = iaHome !== undefined && sameFile(resolve(root, '.ia'), iaHome);
    return existsSync(resolve(root, '.ia/src')) && !home ? root : undefined;
  }
  return discoverRoot(cwd, iaHome);
}

/**
 * The workspace's installed copy an `ia` may run for the workspace at `root`, or `null` (consumer-cli-contract §1.2,
 * Decision 3): the copy resolveWorkspaceCli finds, up to the workspaces root that hoists it. A copy other than `running`
 * is refused unless the user explicitly set `IA_ALLOW_HANDOFF=1` or granted pin-scoped trust in `<IA home>/config.json`
 * matching `(root, local.version, local.packageRoot)`; `IA_NO_HANDOFF=1` always overrides trust, and a copy the
 * repository commits (or an inconclusive Git check inside a work tree) is always refused. Thus neither a typed command
 * (handoffTarget) nor the console (console/load.ts, console/app.ts) treats repository-selected package metadata as
 * authority to execute code. The running copy is returned as found, since running it runs nothing new; git is asked
 * only about an authorized different copy, and a git that cannot answer inside a work tree refuses the copy (committed).
 */
export function runnableCopy(
  root: string,
  input: {
    readonly env: Readonly<Record<string, string | undefined>>;
    /** The running copy's package root. */
    readonly running: string;
    readonly iaHome?: string | null | undefined;
    readonly committed?: (packageRoot: string) => boolean;
  },
): LocalCli | null {
  const canonicalRoot = real(root);
  const local = resolveWorkspaceCli(canonicalRoot).local;
  if (local === null || sameFile(local.packageRoot, input.running)) return local;
  if (input.env[NO_HANDOFF] === '1') return null;
  const allowedByEnv = input.env[ALLOW_HANDOFF] === '1';
  if (!allowedByEnv) {
    const home = input.iaHome === undefined ? iaHomeOf(input.env) : input.iaHome;
    const trusted = findTrustedWorkspace(home, canonicalRoot);
    if (trusted === null || !matchesTrustedCopy(trusted, canonicalRoot, local)) return null;
  }
  return (input.committed ?? committed)(local.packageRoot) ? null : local;
}

/**
 * Explains why `runnableCopy` did (or did not) authorize a workspace's installed CLI copy, reusing
 * `evaluateWorkspaceTrust` so step runners report trust expiration, untrusted copies, committed blocks, or
 * `IA_NO_HANDOFF=1` accurately instead of claiming the copy is not installed.
 */
export function explainUnrunnableCopy(
  root: string,
  input: {
    readonly env: Readonly<Record<string, string | undefined>>;
    /** The running copy's package root. */
    readonly running: string;
    readonly iaHome?: string | null | undefined;
    readonly committed?: (packageRoot: string) => boolean;
  },
): WorkspaceTrustEvaluation {
  return evaluateWorkspaceTrust({
    root,
    running: input.running,
    env: input.env,
    ...(input.iaHome === undefined ? {} : { iaHome: input.iaHome }),
    ...(input.committed === undefined ? {} : { committed: input.committed }),
  });
}

/**
 * The workspace's installed copy when it is not this one, or `null`. Bare `ia`, `--user`, an extension's commands,
 * `doctor --host`, `workspaces` (user state: it opens no workspace), and `versions` (the launching CLI exclusively owns
 * version inspection and workspace handoff trust grant/revocation) always answer here, as does a malformed IA home
 * (`iaHome` undefined), which this copy refuses. As in dispatch (consumer.ts), an extension never takes a core token:
 * such a token is the core command's, and hands off.
 */
export function handoffTarget(input: {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly packageRoot: string;
  readonly iaHome: string | undefined;
  readonly extensions: readonly string[];
  readonly coreTokens: ReadonlySet<string>;
  readonly committed?: (packageRoot: string) => boolean;
}): LocalCli | null {
  const { argv, env } = input;
  const command = argv[0];
  if (command === undefined) return null;
  if (!input.coreTokens.has(command) && input.extensions.includes(command)) return null;
  if ((env[HANDOFF_FROM] ?? '') !== '' || input.iaHome === undefined) return null;
  const tokens = options(argv);
  if (tokens.includes('--user')) return null;
  if (command === 'workspaces') return null;
  if (command === 'versions') return null;
  if (command === 'doctor' && tokens.some((token) => token === '--host' || token.startsWith('--host='))) return null;
  const root = rootFromArgv(argv, input.cwd, input.iaHome);
  const local =
    root === undefined
      ? null
      : runnableCopy(root, {
          env,
          running: input.packageRoot,
          iaHome: input.iaHome,
          ...(input.committed === undefined ? {} : { committed: input.committed }),
        });
  return local === null || sameFile(local.packageRoot, input.packageRoot) ? null : local;
}

/**
 * The signals a terminal sends the whole foreground group. While the child runs, this copy ignores them: the child
 * receives each itself and decides, so the prompt does not return while it is still finishing, and Windows does not
 * end this copy with its own status in place of the child's.
 */
const FORWARDED: readonly NodeJS.Signals[] = [
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  ...(process.platform === 'win32' ? (['SIGBREAK'] as const) : []),
];
const ignore = (): void => {};

/** Runs the target with inherited stdio and returns its exit code; throws when it cannot be started. */
export function handOff(target: LocalCli, argv: readonly string[], env: NodeJS.ProcessEnv, from: string): number {
  for (const signal of FORWARDED) process.on(signal, ignore);
  try {
    const result = spawnSync(process.execPath, [target.entry, ...argv], {
      stdio: 'inherit',
      env: { ...env, [HANDOFF_FROM]: from },
    });
    if (result.error !== undefined) throw result.error;
    // §3: a child that ended on a signal ends this invocation as an interruption, 130.
    return result.status ?? 130;
  } finally {
    for (const signal of FORWARDED) process.off(signal, ignore);
  }
}
