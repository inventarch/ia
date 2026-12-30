import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { dispatch } from '../src/consumer.js';
import type { Extension, Host, Result } from '../src/consumer.js';
import { runCli } from '../src/main.js';
import { quote } from '../src/render.js';
import { scratch } from './scratch-fixture.js';
export { cleanup, scratch } from './scratch-fixture.js';

export const repository = resolve(import.meta.dirname, '../../..');
export const cli = resolve(repository, 'apps/cli');
/** Expected shell arguments address a Windows root with portable separators; diagnostic paths retain native bytes. */
export const commandRoot = (root: string): string => (process.platform === 'win32' ? root.replaceAll('\\', '/') : root);
export const quoteCommandRoot = (root: string): string => quote(commandRoot(root));
export const commandRoots = (argv: readonly string[]): readonly string[] =>
  argv.map((value, index) => (argv[index - 1] === '--root' ? commandRoot(value) : value));
export const FIXTURE = resolve(repository, 'packages/compliance/fixtures/loop');
/** The fixture's one deliberately foreign record; removing it leaves a workspace that admits. */
export const FOREIGN = '.ia/src/systems/agent-system/records/foreign.ia';
/** A record the formatter accepts: an authored instance of an admitted system, not a declaration or a schema. */
export const FORMATTABLE = '.ia/src/systems/governance-system/records/sample-procedure.ia';

/** The descriptor `ia pack` is given in these tests; `fixture/foundation` is packed from the loop fixture itself. */
export const DESCRIPTOR = {
  formatVersion: 1,
  id: 'fixture/foundation',
  version: '0.1.0',
  distribution: 'workspace-system/definition/distribution/foundation-distribution',
  engine: '^0.1.0',
  language: ['1.0'],
  dependencies: [],
  assets: [{ path: 'LICENSE', role: 'license' }],
  source: {
    repository: 'https://fixture.example/source-workspaces/foundation',
    commit: 'a'.repeat(64),
    recipe: 'ustar-v1',
    epoch: 1_700_000_000,
  },
  license: 'UNLICENSED',
  description: 'Consumer CLI example fixture',
};

/** Writes the source `path` of the workspace at `root`. */
export function writeSource(root: string, path: string, lines: readonly string[]): void {
  mkdirSync(dirname(resolve(root, path)), { recursive: true });
  writeFileSync(resolve(root, path), ['#! ia 1.0', '', ...lines, ''].join('\n'));
}
interface OwnWord {
  /** The schema asks for `execution.effects` too, and the record has it: all that the public `capability` needs. */
  readonly effects?: boolean;
  /** What the system gives of the word when `base`, a system of the language base, gives the rest; else both. */
  readonly gives?: 'registration' | 'schema';
  readonly base?: string;
  /** Another word that the system registers. The two name each other's schemas, so each schema is still named once. */
  readonly swaps?: string;
  /** The word is built into the language: its schema is `kernel-<word>`, and open, so the language's records fit. */
  readonly builtIn?: boolean;
}
/**
 * Gives the workspace at `root` a system, `system`, with its own version of `word`: the registration, a schema that
 * asks for a meaning alone, and the record `@<word> oak`.
 */
export function ownWord(root: string, system: string, word: string, options: OwnWord = {}): void {
  const { effects = false, gives, base, swaps, builtIn = false } = options,
    folder = `.ia/src/systems/${system}`,
    own = builtIn ? `kernel-${word}` : word,
    names = swaps === undefined ? { [word]: own } : { [word]: swaps, [swaps]: word },
    /** Each word that the system registers, with the schema that it names. */
    registered = gives === 'schema' ? [] : Object.entries(names);
  writeSource(root, `${folder}/system.ia`, [
    `@system ${system}`,
    '  provider "example.local"',
    '  version "1.0.0"',
    '  describes "The words of one workspace."',
    `  steward @agent ${system}-steward`,
    '  requires',
    ...(base === undefined ? [] : [`    - ${base}`]),
    '    - agent-system',
    '    - workspace-system',
    ...(registered.length === 0 ? [] : ['  discriminators']),
    ...registered.flatMap(([name, schema]) => [
      `    ${name} lowers to definition`,
      '      category representation',
      `      facets [${name}]`,
      `      schema @schema ${schema}`,
      '      artifact-set product-definition',
      '      primitive Attention',
      '      move Observation',
    ]),
    '',
    `@agent ${system}-steward`,
    '  meaning',
    '    says "Owns the words of this system."',
    '    answers "Who owns these words?"',
    '  governance',
    `    applies [${registered.map(([name]) => name).join(', ')}]`,
  ]);
  if (gives !== 'registration')
    writeSource(root, `${folder}/schemas/${own}.schema.ia`, [
      `@schema ${own}`,
      '  lowers to definition',
      '  sections',
      '    must have meaning',
      ...(effects ? ['    must have execution'] : []),
      builtIn ? '    open' : '    closed',
      '  fields',
      '    must have meaning.says as text',
      '    must have meaning.answers as text',
      ...(effects ? ['    must have execution.effects as list of id'] : []),
    ]);
  writeSource(root, `${folder}/records/oak.ia`, [
    `@${word} oak`,
    '  meaning',
    '    says "Something made of oak."',
    '    answers "What is made of oak?"',
    ...(effects ? ['  execution', '    effects [read]'] : []),
  ]);
}

/** A copy of the committed loop fixture, admitted unless `foreign` keeps its deliberate defect. */
export function workspace(options: { readonly foreign?: boolean } = {}): string {
  const root = resolve(scratch('workspace'), 'workspace');
  cpSync(FIXTURE, root, { recursive: true });
  if (options.foreign !== true) rmSync(resolve(root, FOREIGN));
  return root;
}
/**
 * A copy of the conformance corpus, which authors no work records, with one of the runtime's delivery fixtures
 * (packages/runtime/tests/fixtures/delivery) laid over its `.ia/src`: `base` (one plan, two milestones, five tasks),
 * `cycle` (tasks that require each other) or `plans` (two authored plans).
 */
export function delivery(overlay: 'base' | 'cycle' | 'plans' = 'base'): string {
  const root = resolve(scratch('delivery'), 'workspace');
  for (const source of ['examples/conformance/native', `packages/runtime/tests/fixtures/delivery/${overlay}`])
    cpSync(resolve(repository, source), resolve(root, '.ia/src'), { recursive: true });
  return root;
}
/** A workspace plus the LICENSE and descriptor `ia pack` needs to build `fixture/foundation`. */
export function packable(): string {
  const root = workspace();
  writeFileSync(resolve(root, 'LICENSE'), 'Fixture only; no external publication.\n');
  mkdirSync(resolve(root, '.ia/work'), { recursive: true });
  writeFileSync(resolve(root, '.ia/work/descriptor.json'), JSON.stringify(DESCRIPTOR) + '\n');
  return root;
}
export interface HostOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly interactive?: boolean;
  /** §2.0's confirmation: the lines stdin would hand back, in order. An exhausted script is EOF, which declines. */
  readonly answers?: readonly string[];
  /** Everything the interaction wrote — the change summary, then the question — in the order it was written. */
  readonly prompts?: string[];
  /** §5's interruption: the signal the entry point would abort on SIGINT or SIGTERM. */
  readonly signal?: AbortSignal;
  /** The addresses a registry host resolves to; one public address for every name by default, so none is looked up. */
  readonly resolve?: Host['resolve'];
}
/**
 * Every host carries an IA_HOST_HOME (the alias for IA_HOME): the caller's, or a fresh scratch directory. `ia host`
 * and `ia init --host` materialize the payload under it, so without one an in-process test would write the real IA
 * home (host plugin distribution spec §3). No test needs the variable absent; one that did would have to opt out here.
 * IA_CONFIG_HOME is supplied the same way, so registry routing (registry spec §4 level 4) reads an empty scratch
 * directory and never the real per-user `registries.json`.
 */
export function makeHost(options: HostOptions = {}): Host {
  const given = options.env ?? {};
  const env = {
    ...given,
    ...(given['IA_HOST_HOME'] === undefined ? { IA_HOST_HOME: scratch('host-home') } : {}),
    ...(given['IA_CONFIG_HOME'] === undefined ? { IA_CONFIG_HOME: scratch('config-home') } : {}),
  };
  const terminal = { env, isTTY: options.isTTY ?? false, columns: options.columns };
  const answers = [...(options.answers ?? [])];
  return {
    cwd: options.cwd ?? repository,
    env,
    stdout: terminal,
    stderr: terminal,
    // The real entry point points `write` at stderr and `read` at one line of stdin; here both are captured, so a
    // test observes the exact bytes the question put on the wire without owning a terminal.
    interaction: {
      interactive: options.interactive ?? false,
      write: (text: string) => {
        options.prompts?.push(text);
      },
      read: () => Promise.resolve(answers.length === 0 ? null : answers.shift()!),
    },
    version: '9.9.9',
    packageRoot: cli,
    resolve: options.resolve ?? (async () => [{ address: '93.184.215.14', family: 4 }]),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}
/**
 * The programs a next action may name: this binary, the distribution binary it ships with, and repository
 * tooling. An argument with a space is JSON-quoted inside the command (`quote` in render.ts), so it is one argument here
 * too.
 */
const ARGUMENT = String.raw`(?:"(?:[^"\\]|\\.)*"|[^\s"]+)`;
export const COMMAND = new RegExp(String.raw`"((?:ia|ia-distribution|pnpm)(?: ${ARGUMENT})*)"`, 'g');
export const commandsIn = (next: string): readonly string[] => [...next.matchAll(COMMAND)].map((match) => match[1]!);
/** The argv of the first command a next action names, each argument unquoted as a shell hands it over, the program dropped. */
export const nextArgv = (next: string): string[] =>
  [...(commandsIn(next)[0] ?? '').matchAll(new RegExp(ARGUMENT, 'g'))]
    .map((match) => (match[0].startsWith('"') ? (JSON.parse(match[0]) as string) : match[0]))
    .slice(1);
/**
 * Why a next action breaks the one-command rule (consumer CLI contract §4), or null when it keeps it: exactly one
 * quoted command, and no option spelled outside it, because an option in prose (`or pass --registry <url|dir>`)
 * offers a second invocation.
 */
export function nextDefect(next: string): string | null {
  const commands = commandsIn(next);
  if (commands.length !== 1) return `names ${commands.length} commands`;
  const prose = next.replace(COMMAND, '').match(/(?<![\w-])--[a-z][\w-]*/g);
  return prose === null ? null : `spells ${prose.join(', ')} outside its command`;
}
/** A refusal's next action, from its `--json` object or its human `→` line, or null for any other result. */
function refusalNext(result: Result): string | null {
  if (result.exitCode === 0) return null;
  const line = result.stdout.trim();
  if (line.startsWith('{') && !line.includes('\n')) {
    let body: { readonly ok?: unknown; readonly next?: unknown };
    try {
      body = JSON.parse(line) as typeof body;
    } catch {
      return null;
    }
    return body.ok === false && typeof body.next === 'string' ? body.next : null;
  }
  return result.stderr.replace(/\s+/g, ' ').split('→ ')[1]?.trim() ?? null;
}

/**
 * The version 1 machine routes run as the binary runs them (`runCli`), from the invocation's cwd, so a next action naming
 * one, such as the `ia report --root <root>` a refused `@mandate`'s refusal names, runs here as it would from
 * a shell there: a relative `--root` is read against that cwd, and without one the route opens the cwd. stdin is never
 * read: a route given `--params -` reads an empty object.
 */
const legacyFrom =
  (cwd: string) =>
  (argv: readonly string[]): ReturnType<typeof runCli> => {
    const at = argv.indexOf('--root');
    const rooted =
      at === -1
        ? [...argv, '--root', cwd]
        : argv.map((token, index) => (index === at + 1 ? resolve(cwd, token) : token));
    return runCli(rooted, () => '{}');
  };
const extensions: readonly Extension[] = [];
/**
 * One in-process invocation. Every refusal any suite provokes is held to the one-command rule here, so a next action
 * a verb computes at run time is checked wherever a test reaches it, not only where a test asserts its text.
 */
export async function run(argv: readonly string[], options: HostOptions = {}): Promise<Result> {
  const host = makeHost(options),
    result = await dispatch(argv, host, legacyFrom(host.cwd), extensions);
  const next = refusalNext(result),
    defect = next === null ? null : nextDefect(next);
  if (defect !== null)
    throw new Error(`One next command: ia ${argv.join(' ')} refused, and its next action ${defect}: ${next}`);
  return result;
}
