/**
 * The consumer shell: docs/specs/consumer-cli-contract/README.md §§1.2, 3, 4, 5 and 6.
 *
 * Everything here is pure with respect to the process. The host — argv, environment, cwd, both stream
 * descriptions and the package version — arrives as a parameter and the result is returned as text, so a test
 * observes exactly the bytes the entry point writes and §5's `--json` invariant is checkable without a
 * subprocess. Progress is not produced by any verb in this release; §6 permits its absence and requires the
 * terminal state line, which every verb prints as text.
 */
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Resolver } from '@inventarch/distribution/registry';
import type { Arguments, Grammar, OptionSpec } from './args.js';
import { parseArguments, UsageError } from './args.js';
import type { CommandSpec, Group } from './commands.js';
import {
  COMMANDS,
  COMMON_OPTIONS,
  CORE_TOKENS,
  findCommand,
  LEGACY_OPERATIONS,
  nearestTokens,
  RESERVED_TOKEN,
} from './commands.js';
import { runCapture } from './capture.js';
import { discoverRoot, iaHomeOf } from './discovery.js';
import { runDistribute } from './distribute.js';
import { runDoctor } from './doctor.js';
import { runFormat } from './format.js';
import { runHost, runRecovery } from './host.js';
import { runAdopt } from './adopt.js';
import { runInit } from './init.js';
import { runInspect } from './inspect.js';
import { runNext } from './next.js';
import { runFloor } from './floor.js';
import { runKit } from './kit.js';
import { runPack } from './pack.js';
import { runPosition } from './position.js';
import { runPreview } from './preview.js';
import { runAuthor } from './author.js';
import { gatedNext, inertNext } from './profile.js';
import type { Gate } from './profile.js';
import type { ExtensionConsole } from './doctor-extensions.js';
import { runProject } from './project.js';
import { runRead } from './read.js';
import { runKnowledge } from './kb.js';
import { selectKnowledgeCommand } from './kb-commands.js';
import { runValidate } from './validate.js';
import { runVersions } from './versions.js';
import { runVocabulary } from './vocabulary.js';
import { runWorkspaces } from './workspaces.js';
import type { AdviceContext, Capabilities, Terminal, Token } from './render.js';
import {
  atom,
  document,
  entry,
  errorBlock,
  fieldRows,
  quote,
  remedyWords,
  resolveCapabilities,
  safeRootAdvice,
  sectionLabel,
  terminalText,
  words,
} from './render.js';

/**
 * §2.0's one question, described rather than performed — the same move `render.ts` makes for the terminal.
 * The reader and the writer arrive from the entry point, so the decision is a pure function of a string and a test
 * observes the exact bytes the question put on the wire. Unlike a rendered result this cannot be returned as text:
 * the prompt has to be written before the answer can be read.
 */
export interface Interaction {
  /** §2.0: both stdin and stdout are terminals. A question that cannot be answered is never asked. */
  readonly interactive: boolean;
  /** §5 keeps every prompt off stdout, so the entry point points this at stderr. */
  readonly write: (text: string) => void;
  /** One line of input, or null at EOF, on a closed stdin, or where stdin cannot be read at all. */
  readonly read: () => Promise<string | null>;
}
/** §2.0: `y` or `yes`, in any case and ignoring surrounding space. Everything else, EOF included, declines. */
export const consents = (answer: string | null): boolean =>
  answer !== null && ['y', 'yes'].includes(answer.trim().toLowerCase());
/**
 * Shows the change summary, asks once, and reports the answer. What a declined answer means belongs to the caller:
 * §2.0 makes declining an answer to the question, not a failure of the command.
 */
export async function confirm(interaction: Interaction, summary: string, question: string): Promise<boolean> {
  interaction.write(summary);
  interaction.write(question);
  return consents(await interaction.read());
}

export interface Host {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: Terminal;
  readonly stderr: Terminal;
  /** §2.0: `--apply` may prompt only when a question can actually be asked and answered. */
  readonly interaction: Interaction;
  readonly version: string;
  /** The directory holding `assets/`, so §2.2's catalogue travels with the package rather than the workspace. */
  readonly packageRoot: string;
  readonly signal?: AbortSignal;
  /** Resolves a registry host before it is contacted (registry spec §5.1); the system resolver by default. */
  readonly resolve?: Resolver;
  /**
   * Called once, only when §1.2's dispatch has selected a consumer verb. §3 forbids a SIGINT handler on the legacy
   * route's path, so the entry point installs its cleanup here rather than at startup.
   */
  readonly onConsumerRoute?: () => void | (() => void);
}
export interface Result {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}
export interface Context {
  readonly host: Host;
  readonly command: CommandSpec;
  readonly args: Arguments;
  readonly caps: Capabilities;
  readonly json: boolean;
  /**
   * The invocation's mandate gate (profile.ts): a gated command's profile, once it allows the command, so a refusal the
   * command raises later names a next command the same actor may run. Absent where no dispatcher made one.
   */
  readonly gate?: Gate;
  /** The extension table dispatch was given; doctor reads each extension's console checks from it. */
  readonly extensions?: readonly Extension[];
}

/**
 * §4: a refusal carries the service's own code unchanged, its exit class, and where it happened. It also names its
 * next action, which quotes exactly one command carrying every value
 * this invocation supplied that the command needs. A manual step the CLI cannot take for the user (delete or move a
 * named file, set a variable) may come first; an explanation may follow. It spells no other command or option.
 *
 * The published constructor keeps its 1.x form: `where` and `next` default to null, and a refusal without a next action
 * of its own is given `serviceNext`'s when it is rendered, so `--json` `next` is always a string. Every construction
 * site in this CLI still names its next action explicitly; tests/refusal-next.test.ts fails a site that omits it or
 * passes null.
 */
export class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exit: number,
    readonly where: { readonly path?: string; readonly line?: number; readonly identity?: string } | null = null,
    readonly next: string | null = null,
    /**
     * The error block's location when there is no `where`: the invocation that was refused, rendered but never
     * serialized.
     */
    readonly at: string | null = null,
    readonly registryIntent?: AdviceContext['registryIntent'],
    /** A machine-readable account of the refusal, serialized under `details` by `--json`. */
    readonly details: unknown = null,
  ) {
    super(message);
    this.name = 'Refusal';
  }
}

/**
 * §5's interruption at the first signal, raised by a verb that had already written when it observed the signal. The
 * JSON result stays §5's fixed object plus `next`; the one stderr line gains the rerun that finishes the work, which
 * `ia init` must name once it has written anything.
 */
export class Interrupted extends Error {
  constructor(readonly next: string) {
    super('Interrupted.');
    this.name = 'Interrupted';
  }
}

/**
 * Results whose handler answered an interruption itself, so §3's 130 does not replace them. Only §2.16's offer to track
 * does this: it is asked after `init` has initialized the target, and a signal at its question declines it, so the
 * completed `init` keeps its own report and exit code.
 */
const answered = new WeakSet<Result>();
export function answeredInterruption(result: Result): Result {
  answered.add(result);
  return result;
}

const IA_CODE = /^IA-[A-Z]+-[A-Z-]+$/;
const codeOf = (error: unknown): string | undefined => {
  if (error === null || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = (error as { code: unknown }).code;
  return typeof code === 'string' && IA_CODE.test(code) ? code : undefined;
};
/** The refused invocation a fallback next command is spelled for: its verb, or none for the binary, and `--root` as given. */
export interface Refused {
  readonly command: string | null;
  readonly root?: string | undefined;
  readonly roots?: readonly string[];
  readonly advice?: AdviceContext;
}
/** Root spellings already selected by an invocation; failed usage performs no filesystem discovery. */
function suggestionRoots(cwd: string, supplied: string | undefined, inspect: boolean): readonly string[] {
  const roots = supplied === undefined ? [cwd] : [supplied, resolve(cwd, supplied)];
  if (!inspect) return roots;
  if (supplied === undefined) {
    try {
      const found = discoverRoot(cwd);
      if (found !== undefined) roots.push(found);
    } catch {
      /* Keep the original refusal if discovery itself is unavailable. */
    }
  }
  for (const root of [...roots]) {
    try {
      roots.push(realpathSync(root));
    } catch {
      /* Missing roots keep their original spelling. */
    }
  }
  return roots;
}
/** Code areas whose refusals concern authored records, so their findings are what `ia validate` reports. */
const RECORD_AREAS: ReadonlySet<string> = new Set(['COMP', 'GRAPH', 'LANG']);
/**
 * The next action for a service refusal that reaches the shell with no next action of its own: usage names the verb's
 * own help; a record finding (`IA-COMP-*`, `IA-GRAPH-*`, `IA-LANG-*`) names `ia validate`; every other code, an
 * unrecognized failure included, names `ia doctor`, which observes the runtime, workspace, installation and host state
 * such a refusal comes from. Both carry `--root` when the refused invocation gave it. A verb that knows a more exact
 * repair names it at the refusal instead.
 */
export function serviceNext(code: string, refused: Refused): string {
  if (code === 'IA-CLI-USAGE')
    return `Run "${refused.command === null ? 'ia' : `ia ${refused.command}`} --help" for the accepted syntax.`;
  const rooted = refused.root === undefined ? '' : ` --root ${quote(refused.root)}`;
  return RECORD_AREAS.has(code.split('-')[1] ?? '')
    ? `Run "ia validate${rooted}" for the workspace's located findings.`
    : `Run "ia doctor${rooted}" for the observed runtime, workspace, installation and host state.`;
}
/**
 * §4: the consumer never rewrites a service's code, and this function never assigns class 4: every unmapped failure
 * is class 3. Class 4 arrives only as a Refusal a verb built, which passes through unchanged: distribute.ts refuses
 * an `install`, `update` or `restore` that cannot reach or read a remote registry or archive at exit 4 (§3). With the
 * refused invocation named, the next action is `serviceNext`'s spelled for it; without, it is null as in 1.x, and
 * `renderRefusal` supplies the fallback.
 */
export function refusalOf(error: unknown, refused?: Refused): Refusal {
  if (error instanceof Refusal) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof UsageError)
    return new Refusal(
      'IA-CLI-USAGE',
      message,
      2,
      null,
      refused === undefined ? null : serviceNext(error.code, refused),
    );
  const code = codeOf(error) ?? 'IA-CLI-FAILED';
  return new Refusal(code, message, 3, null, refused === undefined ? null : serviceNext(code, refused));
}

/**
 * §4, §5 and §6. Human mode renders the block on stderr; `--json` emits the one object on stdout. Every refusal names
 * one next command, at this boundary too: a refusal built without a next action (the 1.x constructor form) is given
 * `serviceNext`'s, spelled for `refused` when the caller names the refused invocation.
 */
export function renderRefusal(
  refusal: Refusal,
  caps: Capabilities,
  json: boolean,
  refused: Refused = { command: null },
): Result {
  const next = safeRootAdvice(
    refusal.next ?? serviceNext(refusal.code, refused),
    [refused.root, ...(refused.roots ?? [])],
    refused.advice === undefined ? undefined : { ...refused.advice, registryIntent: refusal.registryIntent },
  );
  const located =
    refusal.where?.path === undefined || refusal.where.path === ''
      ? null
      : refusal.where.line === undefined
        ? refusal.where.path
        : `${refusal.where.path}:${refusal.where.line}`;
  const location = located ?? refusal.at;
  if (json) {
    const body = {
      version: 1,
      ok: false,
      code: refusal.code,
      message: stripFor(refusal.message, refusal.code, located, refusal.where?.identity ?? null),
      exit: refusal.exit,
      where:
        refusal.where === null
          ? null
          : {
              path: refusal.where.path ?? null,
              line: refusal.where.line ?? null,
              identity: refusal.where.identity ?? null,
            },
      next,
      ...(refusal.details === null ? {} : { details: refusal.details }),
    };
    return { exitCode: refusal.exit, stdout: JSON.stringify(body) + '\n', stderr: '' };
  }
  // A refusal repeats caller and authored text (a path, an identity, a value), so its controls are escaped.
  const block = errorBlock(
    {
      location: location === null ? null : terminalText(location),
      ...(refusal.where?.identity === undefined ? {} : { identity: terminalText(refusal.where.identity) }),
      code: refusal.code,
      message: terminalText(refusal.message),
      // The command it names stays on one line, so it is copied and run as printed.
      next: remedyWords(terminalText(next)),
    },
    { depth: 0 },
    caps,
  );
  return { exitCode: refusal.exit, stdout: '', stderr: document([block]) };
}
/** The error block's strip rule applied to the serializer as well as the renderer, so both carry the same message. */
export const stripFor = (message: string, code: string, location: string | null, identity: string | null): string => {
  let text = message;
  for (const prefix of [location, identity, code])
    if (prefix && text.startsWith(prefix + ': ')) text = text.slice(prefix.length + 2);
  return text;
};

const OPTION_ORDER = ['root', 'json', 'no-color', 'ascii', 'yes', 'quiet', 'help'] as const;
export const optionLabel = (name: string, short: string | undefined, placeholder: string | undefined): string =>
  `${short === undefined ? '' : `-${short}, `}--${name}${placeholder === undefined ? '' : ` ${placeholder}`}`;
const optionRows = (grammar: Grammar): readonly { readonly label: string; readonly value: readonly Token[] }[] =>
  grammar.options
    .filter((row) => row.refuse === undefined)
    .map((row) => ({
      label: optionLabel(
        row.name,
        row.short,
        row.kind === 'value'
          ? (row.placeholder ?? (row.values === undefined ? '<value>' : `<${row.values.join('|')}>`))
          : undefined,
      ),
      value: words(row.summary),
    }));

export interface Namespace {
  readonly token: string;
  readonly summary: string;
}
const groupBlock = (group: Group, label: string, caps: Capabilities): readonly string[] => [
  sectionLabel(label, caps),
  ...fieldRows(
    COMMANDS.filter((command) => command.group === group).map((command) => ({
      label: command.name,
      value: words(command.summary),
    })),
    { depth: 1 },
    caps,
  ),
];

/**
 * §1.2 and §3. The nine legacy operations are listed verbatim under their own heading, together with their own
 * usage line, because the consumer help is the only place a reader learns that the machine protocol exists and is
 * unchanged. One row points at each operation's own help. Private namespaces are supplied by the caller so that a tree
 * without them prints a help text that does not mention them.
 */
export function renderHelp(host: Host, caps: Capabilities, namespaces: readonly Namespace[]): string {
  const common = OPTION_ORDER.map((name) => COMMON_OPTIONS.find((row) => row.name === name)!);
  return document([
    entry(
      [[atom('ia', 'bold', 0), atom(`${host.version} — author, capture and distribute .ia records`)]],
      { depth: 0 },
      caps,
    ),
    [sectionLabel('Usage', caps), ...entry([words('ia <command> [options]')], { depth: 1 }, caps)],
    groupBlock('workspace', 'Workspace', caps),
    groupBlock('distribution', 'Distribution', caps),
    [
      sectionLabel('Machine protocol — frozen, JSON in, one JSON line out, no color', caps),
      ...entry([[atom(LEGACY_OPERATIONS.join('  '))]], { depth: 1 }, caps),
      ...entry(
        [[atom('Usage: ia', null, 0), ...words('<operation> [--root <workspace>] [--params <JSON|->]')]],
        { depth: 1 },
        caps,
      ),
      ...fieldRows(
        [
          { label: 'ia <operation> --help', value: words('Parameters, refusals and an example for one operation') },
          ...namespaces
            .filter((namespace) => !CORE_TOKENS.has(namespace.token))
            .map((namespace) => ({
              label: `ia ${namespace.token} --help`,
              value: words(namespace.summary),
            })),
        ],
        { depth: 1 },
        caps,
      ),
    ],
    [
      sectionLabel('Common options', caps),
      ...fieldRows(
        [
          ...common.map((row) => ({
            label: optionLabel(row.name, row.short, row.kind === 'value' ? row.placeholder : undefined),
            value: words(row.summary),
          })),
          { label: '--version', value: words('Print the version') },
        ],
        { depth: 1 },
        caps,
      ),
    ],
    entry([words('Run "ia <command> --help" for one command\'s full syntax.')], { depth: 0 }, caps),
  ]);
}

export function renderCommandHelp(command: CommandSpec, caps: Capabilities): string {
  return document([
    entry([[atom(`ia ${command.name}`, 'bold', 0), ...words(command.summary, null, 2)]], { depth: 0 }, caps),
    [
      sectionLabel('Usage', caps),
      ...command.syntax.flatMap((line) => entry([[atom(line, null, 0)]], { depth: 1 }, caps)),
    ],
    [sectionLabel('Options', caps), ...fieldRows(optionRows(command.grammar), { depth: 1 }, caps)],
  ]);
}

/** §1.2's discovery lives in discovery.ts, which the `ia` bin loads alone; every importer of this module keeps both. */
export { discoverRoot, iaHomeOf };
/**
 * The refused invocation spelled again from what the parser understood, so a next action that reruns it carries every
 * argument this invocation supplied that the rerun needs: its positionals, then the verb's own options in grammar
 * order, `--root` last, each value quoted. As the install, host and init reruns are, it is the verb's plan: an optional
 * `--apply` is left out, and `ia restore`'s required one is kept with `--yes`, confirmed as every printed apply is. The
 * other common flags only shape the output, so none is spelled. `changes` replaces the positionals or one option's
 * values with the argument the remedy asks the user to correct.
 */
export function respell(
  context: Pick<Context, 'command' | 'args'>,
  changes: {
    readonly positionals?: readonly string[];
    readonly options?: Readonly<Record<string, readonly string[]>>;
  } = {},
): string {
  const { command, args } = context;
  const common = new Set(COMMON_OPTIONS.map((option) => option.name));
  const applies = command.grammar.options.some((option) => option.name === 'apply' && option.required === true);
  const spelled = (option: OptionSpec): readonly string[] =>
    option.kind === 'boolean'
      ? args.flag(option.name) && (option.name !== 'apply' || applies)
        ? [`--${option.name}`]
        : []
      : (changes.options?.[option.name] ?? args.list(option.name)).flatMap((value) => [
          `--${option.name}`,
          quote(value),
        ]);
  const options = [
    ...command.grammar.options.filter((option) => !common.has(option.name)).flatMap(spelled),
    ...(applies ? ['--yes'] : []),
    ...command.grammar.options.filter((option) => option.name === 'root').flatMap(spelled),
  ];
  const positionals = (changes.positionals ?? args.positionals).map(quote);
  // A positional that reads as an option was given after `--`, so it is spelled after one again.
  return positionals.some((value) => value.startsWith('-') && value !== '-')
    ? ['ia', command.name, ...options, '--', ...positionals].join(' ')
    : ['ia', command.name, ...positionals, ...options].join(' ');
}
/**
 * §1.2: the real path of the resolved absolute root, because `workspace()` refuses a relative root and any link on the
 * way to one (`workspace` in `apps/distribution/src/files.ts`). A failed discovery is exit 3 with IA-DB-ROOT-INVALID.
 */
export function requireRoot(context: Context): string {
  const supplied = context.args.value('root');
  if (supplied !== undefined) {
    const path = isAbsolute(supplied) ? resolve(supplied) : resolve(context.host.cwd, supplied);
    // §1.2 names IA-DB-ROOT-INVALID for an unavailable root. The distribution `workspace()` guard would refuse a
    // missing directory as IA-DIST-INPUT-INVALID first, and §4 forbids rewriting a service's code, so the CLI
    // makes the check itself and the service is never reached with a root it would name differently.
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
      throw new Refusal(
        'IA-DB-ROOT-INVALID',
        `Cannot open workspace ${path}: no such directory`,
        3,
        { path },
        `Run "${respell(context, { options: { root: ['<directory>'] } })}" naming an existing directory.`,
      );
    // The root the user chose opens at its real path, as `ia host` resolves it, so a root reached through links (macOS
    // /tmp, a linked checkout) works; every path below it is still checked link by link. The JS `realpathSync`, not
    // `.native`: it keeps each name's case as typed, which the steward guard now folds (`unaliased`). An 8.3
    // short name or a subst drive that the JS form keeps is still an alias to the guard.
    return realpathSync(path);
  }
  const found = discoverRoot(context.host.cwd, iaHomeOf(context.host.env));
  if (found === undefined)
    throw new Refusal(
      'IA-DB-ROOT-INVALID',
      `No .ia/src directory at ${context.host.cwd} or in any parent`,
      3,
      { path: context.host.cwd },
      'Run "ia init" to see what a new workspace here would contain.',
    );
  // A discovered root opens at its real path too: Windows keeps a junction's spelling in the cwd, where POSIX getcwd resolves it.
  return realpathSync(found);
}

export const HELP_TOKENS: ReadonlySet<string> = new Set(['--help', '-h']);
/** `-h` short-circuits before the rest of the grammar, so a command's own help is never gated on it. */
const wantsHelp = (argv: readonly string[]): boolean => {
  const end = argv.indexOf('--');
  return argv.slice(0, end === -1 ? argv.length : end).some((token) => HELP_TOKENS.has(token));
};

type Handler = (context: Context) => Result | Promise<Result>;
/** The consumer verbs §1.2 dispatches to. A verb with no row here is a defect in this table, not a missing feature. */
const HANDLERS: Readonly<Record<string, Handler>> = {
  kb: runKnowledge,
  init: runInit,
  adopt: runAdopt,
  vocabulary: runVocabulary,
  format: runFormat,
  capture: runCapture,
  validate: runValidate,
  preview: runPreview,
  author: runAuthor,
  inspect: runInspect,
  read: runRead,
  position: runPosition,
  next: runNext,
  project: runProject,
  pack: runPack,
  floor: runFloor,
  install: runDistribute('install'),
  update: runDistribute('update'),
  remove: runDistribute('remove'),
  restore: runDistribute('restore'),
  recover: runRecovery,
  workspaces: runWorkspaces,
  kit: runKit,
  doctor: runDoctor,
  host: runHost,
  versions: runVersions,
};

/** Rebuild parsed values without losing option-token disambiguation or the canonical init target position. */
function parsedInvocation(command: CommandSpec, args: Arguments): string {
  const optionTokens = new Set(
    command.grammar.options.flatMap((option) =>
      option.short === undefined ? [`--${option.name}`] : [`--${option.name}`, `-${option.short}`],
    ),
  );
  const options = command.grammar.options.flatMap((option) =>
    option.kind === 'boolean'
      ? args.flag(option.name)
        ? [`--${option.name}`]
        : []
      : args
          .list(option.name)
          .flatMap((value) => (optionTokens.has(value) ? [`--${option.name}=${value}`] : [`--${option.name}`, value])),
  );
  const positionals =
    command.name === 'init'
      ? args.positionals.map((value) => (value.startsWith('-') ? `./${value}` : value))
      : args.positionals;
  const argv = positionals.some((value) => value.startsWith('-'))
    ? [...options, '--', ...positionals]
    : [...positionals, ...options];
  return ['ia', command.name, ...argv].map(quote).join(' ');
}

/** §1.2. Parse, then run; every class-2 check has already happened when a handler is entered. */
export async function runCommand(
  command: CommandSpec,
  argv: readonly string[],
  host: Host,
  extensions: readonly Extension[] = [],
): Promise<Result> {
  const nested = command.name === 'kb' ? selectKnowledgeCommand(command, argv[0]) : undefined;
  if (nested) command = nested;
  const preliminary = resolveCapabilities(host.stdout, {});
  if (wantsHelp(argv)) return { exitCode: 0, stdout: renderCommandHelp(command, preliminary), stderr: '' };
  // Filled by a gated command once its profile allows it; read when the command refuses.
  const gate: Gate = {};
  let caps = preliminary,
    // Kept for the refusal below, whose fallback next action names the root the parser understood. A failed parse
    // leaves none, and its usage refusal names the verb's help, which takes no root.
    args: Arguments | undefined;
  try {
    if (command.name === 'kb' && !nested) throw new UsageError('Choose a kb subcommand; see ia kb --help');
    args = parseArguments(argv, command.grammar);
    const json = args.flag('json');
    caps = resolveCapabilities(host.stdout, {
      ...(args.flag('color') ? { color: true } : args.flag('no-color') ? { color: false } : {}),
      ...(args.flag('ascii') ? { ascii: true } : {}),
      json,
    });
    // §2.0: the confirmation check is part of parsing, so it precedes every class-3 refusal and
    // keeps §1.2's promise that an exit 2 read nothing and wrote nothing. Both branches refuse the same invocation
    // for the same reason — the question §2.0 specifies cannot be put where the answer could come from.
    if (args.flag('apply') && !args.flag('yes')) {
      if (!host.interaction.interactive) throw new UsageError('--apply without a terminal requires --yes');
      // §5: `--json` stdout is one parseable value with no prompt in it, so a terminal does not make it askable.
      if (json) throw new UsageError('--apply --json requires --yes; a --json run is never asked to confirm');
    }
    const context: Context = { host, command, args, caps, json, gate, extensions };
    const handler = HANDLERS[command.name];
    if (handler === undefined)
      throw new Refusal(
        'IA-CLI-FAILED',
        `No handler is installed for ia ${command.name}`,
        3,
        null,
        serviceNext('IA-CLI-FAILED', { command: command.name, root: args.value('root') }),
      );
    host.signal?.throwIfAborted();
    const result = await handler(context);
    if (!answered.has(result)) host.signal?.throwIfAborted();
    return result;
  } catch (error) {
    const suppliedRoot = args?.value('root') ?? (command.name === 'init' ? args?.positionals[0] : undefined);
    const roots = suggestionRoots(
      host.cwd,
      suppliedRoot,
      args !== undefined && !(error instanceof UsageError) && !(error instanceof Refusal && error.exit === 2),
    );
    if (host.signal?.aborted) {
      // An interruption names one next command too — the rerun a verb that had written supplies, or else this
      // invocation rebuilt from the parsed values, so root option spellings cannot bypass its remedy.
      const next = safeRootAdvice(
        error instanceof Interrupted
          ? error.next
          : `Run "${args === undefined ? `ia ${command.name} --help` : parsedInvocation(command, args)}" again.`,
        roots,
        host,
      );
      return {
        exitCode: 130,
        stdout: wantsJson(argv)
          ? JSON.stringify({
              version: 1,
              ok: false,
              code: 'IA-CLI-INTERRUPTED',
              message: 'Interrupted.',
              exit: 130,
              next,
            }) + '\n'
          : '',
        stderr: `Interrupted. ${next}\n`,
      };
    }
    const refused: Refused = { command: command.name, root: args?.value('root'), roots, advice: host };
    const gated = gatedNext(refusalOf(error, refused), gate),
      raw = args === undefined ? gated : inertNext(gated, { command, args, host });
    const refusal =
      raw.where === null && raw.at === null
        ? new Refusal(
            raw.code,
            raw.message,
            raw.exit,
            null,
            raw.next,
            `ia ${command.name}`,
            raw.registryIntent,
            raw.details,
          )
        : raw;
    return renderRefusal(refusal, refusal.exit === 2 ? preliminary : caps, wantsJson(argv), refused);
  }
}
/** A refusal raised before or during parsing still has to honor §5, so `--json` is read from argv directly. */
const wantsJson = (argv: readonly string[]): boolean => {
  const end = argv.indexOf('--');
  return argv.slice(0, end === -1 ? argv.length : end).includes('--json');
};
/** The `--root` and `--params` pairs a machine route admits (`runCli` in main.ts), the first of each, as typed. */
function machineOptions(rest: readonly string[]): readonly string[] {
  const kept = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index]!,
      value = rest[index + 1];
    if ((key === '--root' || key === '--params') && value !== undefined && !kept.has(key)) {
      kept.set(key, value);
      index += 1;
    }
  }
  return [...kept].flat();
}

export interface Extension extends Namespace {
  readonly run: (args: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string }>;
  /**
   * What the extension contributes to the console, as data only (doctor-extensions.ts): areas, offers whose steps are
   * its own commands, and the state file its doctor checks are read from. The public build declares none.
   */
  readonly console?: ExtensionConsole;
}
export interface Legacy {
  (args: readonly string[]): { readonly exitCode: number; readonly stdout: string };
}

/**
 * §1.2's dispatch, in order. The first match wins and the order is normative: the legacy route precedes the consumer
 * route unconditionally, so a legacy operation can never be shadowed by a consumer verb.
 */
export async function dispatch(
  argv: readonly string[],
  host: Host,
  legacy: Legacy,
  extensions: readonly Extension[],
): Promise<Result> {
  const plain = (result: { readonly exitCode: number; readonly stdout: string }): Result => ({ ...result, stderr: '' });
  const token = argv[0];
  const caps = resolveCapabilities(host.stdout, {});
  // The first route, which supersedes `runCli`'s usage exit in main.ts: no arguments is a request for help, not a syntax
  // error. The nine named routes are fixed, and a bare invocation is not one of them.
  if (token === undefined || (argv.length === 1 && HELP_TOKENS.has(token)))
    return { exitCode: 0, stdout: renderHelp(host, caps, extensions), stderr: '' };
  if (argv.length === 1 && token === '--version') return { exitCode: 0, stdout: host.version + '\n', stderr: '' };
  // An extension never takes a core, legacy or reserved token; such a token falls through to its core route.
  const extension = CORE_TOKENS.has(token) ? undefined : extensions.find((candidate) => candidate.token === token);
  if (extension !== undefined) return plain(await extension.run(argv.slice(1)));
  if ((LEGACY_OPERATIONS as readonly string[]).includes(token)) return plain(legacy(argv));
  const command = findCommand(token);
  if (command !== undefined) {
    const dispose = host.onConsumerRoute?.();
    try {
      return await runCommand(command, argv.slice(1), host, extensions);
    } finally {
      dispose?.();
    }
  }
  if (token === 'compile')
    return renderRefusal(
      new Refusal(
        'IA-CLI-USAGE',
        'The ia compile command was removed in 3.0; use ia capture.',
        2,
        null,
        'Run "ia capture --help" for the supported capture command.',
        'ia compile',
      ),
      caps,
      wantsJson(argv),
    );
  if (token === RESERVED_TOKEN)
    return renderRefusal(
      new Refusal(
        'IA-CLI-USAGE',
        `"${RESERVED_TOKEN}" is reserved. Machine operations are invoked directly: ia scope, ia context, ia get.`,
        2,
        null,
        'Run "ia --help" for the machine protocol and the consumer commands.',
        `ia ${RESERVED_TOKEN}`,
      ),
      caps,
      wantsJson(argv),
    );
  const admitted = [
    ...COMMANDS.map((entry) => entry.name),
    ...LEGACY_OPERATIONS,
    ...extensions.map((entry) => entry.token).filter((candidate) => !CORE_TOKENS.has(candidate)),
  ];
  // One command, the nearest token with the rest of the invocation as typed; any other near token is named, not offered
  // as a second command. A machine route admits only its two options, so only those are kept.
  const [nearest, ...also] = nearestTokens(token, admitted);
  const others = also.length === 0 ? '' : ` Also near: ${also.join(', ')}.`;
  const rest =
    nearest !== undefined && (LEGACY_OPERATIONS as readonly string[]).includes(nearest)
      ? machineOptions(argv.slice(1))
      : argv.slice(1);
  let suggestion = nearest === undefined ? 'ia --help' : ['ia', nearest, ...rest].map(quote).join(' ');
  let roots: readonly string[] = [];
  const nearestCommand = nearest === undefined ? undefined : findCommand(nearest);
  if (nearestCommand !== undefined) {
    try {
      const parsed = parseArguments(rest, nearestCommand.grammar);
      suggestion = parsedInvocation(nearestCommand, parsed);
      roots = suggestionRoots(
        host.cwd,
        parsed.value('root') ?? (nearest === 'init' ? parsed.positionals[0] : undefined),
        false,
      );
    } catch {
      suggestion = `ia ${nearest} --help`;
    }
  } else if (nearest !== undefined) {
    const index = rest.indexOf('--root');
    roots = suggestionRoots(host.cwd, index === -1 ? undefined : rest[index + 1], false);
  }
  return renderRefusal(
    new Refusal(
      'IA-CLI-USAGE',
      `Unknown command ${token}`,
      2,
      null,
      nearest === undefined
        ? 'Run "ia --help" for the commands this binary admits.'
        : `Did you mean "${suggestion}"?${others}`,
      `ia ${token}`,
    ),
    caps,
    wantsJson(argv),
    { command: nearest ?? null, roots, advice: host },
  );
}
