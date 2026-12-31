import { expect, it } from 'vitest';
import type { PacketCatalogRow } from '@inventarch/runtime';
import { none, parseArguments, positionals, UsageError } from '../src/args.js';
import type { Grammar, OptionSpec } from '../src/args.js';
import { COMMANDS, commandNames, findCommand, nearestTokens, packetCatalog } from '../src/commands.js';
import { KB_COMMANDS, selectKnowledgeCommand } from '../src/kb-commands.js';

const option = (spec: OptionSpec): OptionSpec => spec;
const OPTIONS: readonly OptionSpec[] = [
  option({ name: 'root', kind: 'value', summary: 'root' }),
  option({ name: 'json', kind: 'boolean', summary: 'json' }),
  option({ name: 'quiet', kind: 'boolean', short: 'q', summary: 'quiet' }),
  option({ name: 'color', kind: 'boolean', conflicts: ['no-color'], summary: 'color' }),
  option({ name: 'no-color', kind: 'boolean', summary: 'no colour' }),
  option({ name: 'domain', kind: 'value', repeatable: true, summary: 'domain' }),
  option({ name: 'severity', kind: 'value', values: ['error', 'warning'], summary: 'severity' }),
  option({ name: 'depth', kind: 'value', integer: { min: 0, max: 3 }, summary: 'depth' }),
  option({ name: 'count', kind: 'value', integer: { min: 1 }, summary: 'count' }),
  option({ name: 'to', kind: 'value', required: true, summary: 'to' }),
  option({ name: 'schema', kind: 'boolean', needsPositional: true, summary: 'schema' }),
  option({ name: 'requests', kind: 'value', excludesPositionals: true, summary: 'requests' }),
  option({ name: 'banned', kind: 'value', refuse: 'banned is not accepted here', summary: 'banned' }),
];
const grammar = (max = Number.POSITIVE_INFINITY, min = 0): Grammar => ({
  options: OPTIONS,
  positionals: max === 0 ? none : positionals('path', min, max),
});
const parse = (argv: readonly string[], shape: Grammar = grammar()) => parseArguments(['--to', 'x', ...argv], shape);
const refuses = (argv: readonly string[], shape: Grammar = grammar()): string => {
  try {
    parseArguments(['--to', 'x', ...argv], shape);
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    expect((error as UsageError).code).toBe('IA-CLI-USAGE');
    return (error as UsageError).message;
  }
  throw new Error(`Expected a usage refusal for ${JSON.stringify(argv)}`);
};

it('accepts both value spellings, boolean flags, short aliases and repeatable options', () => {
  const args = parse(['--root', 'a', '--domain=one', '--domain', 'two', '-q', '--json']);
  expect(args.value('root')).toBe('a');
  expect(args.list('domain')).toEqual(['one', 'two']);
  expect(args.flag('quiet')).toBe(true);
  expect(args.flag('json')).toBe(true);
  expect(args.flag('color')).toBe(false);
  expect(args.value('severity')).toBeUndefined();
  expect(args.integer('depth', 1)).toBe(1);
  expect(parse(['--depth=0']).integer('depth', 1)).toBe(0);
  expect(parse(['--root=with spaces']).value('root')).toBe('with spaces');
});

it('collects repeatable positionals and admits leading dashes only after a bare separator', () => {
  expect(parse(['one', 'two', 'three']).positionals).toEqual(['one', 'two', 'three']);
  expect(parse(['--json', 'one', '--root', 'r', 'two']).positionals).toEqual(['one', 'two']);
  expect(parse(['--', '--json', '-q']).positionals).toEqual(['--json', '-q']);
  expect(parse(['--json', '--', '--root']).flag('json')).toBe(true);
  expect(parse(['--json', '--', '--root']).positionals).toEqual(['--root']);
  expect(refuses(['-x'])).toContain('Unknown option -x');
  expect(refuses(['--nope'])).toContain('Unknown option --nope');
  // A lone `-` is a positional token in the legacy protocol, so it is never silently read as a flag here.
  expect(parse(['-']).positionals).toEqual(['-']);
});

it('refuses duplicates, missing values, unknown values and mutually exclusive combinations', () => {
  expect(refuses(['--root', 'a', '--root', 'b'])).toBe('Duplicate option --root');
  expect(refuses(['--json', '--json'])).toBe('Duplicate option --json');
  expect(refuses(['--root'])).toBe('Option --root requires a value');
  expect(refuses(['--root', '--json'])).toBe('Option --root requires a value');
  expect(refuses(['--root='])).toBe('Option --root requires a value');
  expect(refuses(['--json=1'])).toBe('Option --json does not take a value');
  expect(refuses(['--color', '--no-color'])).toBe('Options --color and --no-color are mutually exclusive');
  expect(refuses(['--no-color', '--color'])).toBe('Options --color and --no-color are mutually exclusive');
  expect(refuses(['--severity', 'loud'])).toBe('Option --severity accepts error, warning; got loud');
  expect(refuses(['--depth', '4'])).toBe('Option --depth accepts an integer from 0 to 3; got 4');
  expect(refuses(['--depth', 'deep'])).toContain('accepts an integer from 0 to 3');
  expect(refuses(['--count', '0'])).toBe('Option --count accepts an integer of at least 1; got 0');
  expect(refuses(['--banned', 'x'])).toBe('banned is not accepted here');
  expect(parse(['--domain', 'a', '--domain', 'a']).list('domain')).toEqual(['a', 'a']);
});

it('enforces required options, dependent options and positional arity before anything is read', () => {
  expect(() => parseArguments([], grammar())).toThrow('Option --to is required');
  expect(refuses(['--schema'])).toBe('Option --schema requires <path>');
  expect(parse(['--schema', 'word']).flag('schema')).toBe(true);
  expect(refuses(['--requests', 'file.json', 'one'])).toBe('Option --requests and <path> are mutually exclusive');
  expect(refuses(['a', 'b'], grammar(1))).toBe('Expected at most 1 <path>; got 2');
  expect(refuses([], grammar(1, 1))).toBe('Expected <path>');
  expect(refuses(['a'], grammar(0))).toBe('Unexpected argument a');
});

it('gives every shipped command a grammar that admits its own documented syntax', () => {
  for (const command of COMMANDS) {
    // KB dispatch selects the subcommand grammar before parsing, so check every documented form against that grammar.
    const forms =
      command.name === 'kb' ? KB_COMMANDS.map((row) => selectKnowledgeCommand(command, row.name)!) : [command];
    for (const form of forms) {
      expect(form.syntax[0]).toContain(`ia ${command.name}`);
      const names = form.grammar.options.map((row) => row.name);
      expect(new Set(names).size).toBe(names.length);
      expect(names).toContain('help');
      expect(names).toContain('json');
      // Every flag the syntax line names has to exist in the grammar, or the help would document a refusal.
      for (const flag of form.syntax.join(' ').matchAll(/--([a-z-]+)/g)) expect(names).toContain(flag[1]);
    }
  }
  // Every surface is implemented: no row carries a refusal note, and init's --host names what it does.
  expect(COMMANDS.filter((command) => 'unimplemented' in command).map((command) => command.name)).toEqual([]);
  expect(findCommand('init')?.grammar.options.find((row) => row.name === 'host')?.summary).toBe(
    'Host to register after initialization',
  );
  expect(findCommand('nope')).toBeUndefined();
});

it('suggests only genuinely near tokens and refuses to guess at an unrelated word', () => {
  expect(
    nearestTokens(
      'validte',
      COMMANDS.map((command) => command.name),
    ),
  ).toEqual(['validate']);
  expect(
    nearestTokens(
      'vocab',
      COMMANDS.map((command) => command.name),
    ),
  ).toEqual([]);
  expect(
    nearestTokens(
      'xyzzy',
      COMMANDS.map((command) => command.name),
    ),
  ).toEqual([]);
  expect(nearestTokens('instal', ['install', 'inspect'])).toEqual(['install']);
});

/** What keeps a catalog row from rendering: its command, or the next command it names, is no verb. */
const catalogDefects = (rows: readonly PacketCatalogRow[]): readonly string[] =>
  rows.flatMap((row) =>
    [row.command, row.next].flatMap((line) => {
      const verb = /^ia ([a-z-]+)/.exec(line)?.[1];
      return verb !== undefined && commandNames.includes(verb)
        ? []
        : [`${row.command}: ${line} names no command of COMMANDS`];
    }),
  );

it('tags the agent commands for the packet catalog in table order, each naming one next command of the table', () => {
  const rows = packetCatalog();
  // The catalog table: each command's mode and the kernel move that mode maps to (CatalogTag holds a row's move to
  // its mode at typecheck; this pins which mode each command is).
  expect(rows.map((row) => [row.command, row.mode, row.move])).toEqual([
    ['ia init', 'effect', 'Execution'],
    ['ia validate', 'validate', 'Verification'],
    // The eighth row added to the catalog.
    ['ia preview', 'validate', 'Verification'],
    // The ninth row added, with the author form.
    ['ia author', 'author', 'Synthesis'],
    ['ia capture', 'effect', 'Execution'],
    ['ia read', 'read', 'Observation'],
    ['ia position', 'read', 'Observation'],
    ['ia next', 'read', 'Observation'],
    // The seventh row added.
    ['ia project', 'effect', 'Execution'],
    // The knowledge commands follow the core commands.
    ['ia kb check', 'validate', 'Verification'],
    ['ia kb search', 'read', 'Observation'],
    ['ia kb read', 'read', 'Observation'],
    ['ia kb resolve', 'read', 'Observation'],
    ['ia kb traverse', 'read', 'Observation'],
    ['ia kb pack', 'validate', 'Verification'],
    ['ia kb pack --apply', 'effect', 'Execution'],
  ]);
  // Each row carries the catalog's five fields only, and its refusal is one line.
  for (const row of rows) {
    expect(Object.keys(row).sort(), row.command).toEqual(['command', 'mode', 'move', 'next', 'refuses']);
    expect(row.refuses.trim(), row.command).not.toBe('');
    expect(row.refuses, row.command).not.toContain('\n');
  }
  expect(catalogDefects(rows)).toEqual([]);
  // An initialized target needs its position, not another init plan whose apply refuses again.
  expect(rows.find((row) => row.command === 'ia init')).toMatchObject({
    refuses: 'a target already initialized; --apply writes nothing',
    next: 'ia position --root <directory>',
  });
  // One next command per row: capture's init remedy belongs only to the uninitialized, error-free case.
  // An initialized missing-source refusal repairs authored source before position instead (init tests pin both modes).
  expect(rows.find((row) => row.command === 'ia capture')).toMatchObject({
    refuses: 'an uninitialized root with no authored @workspace and no source errors; nothing is written',
    next: 'ia init <directory>',
  });
  // A row whose next names a command the table does not hold fails here: the reserved token is no command.
  expect(catalogDefects([...rows, { ...rows[0]!, next: 'ia agent plan' }])).toEqual([
    'ia init: ia agent plan names no command of COMMANDS',
  ]);
  // The builder reads the rows it is given; KB contributes its nested rows instead of a top-level catalog tag.
  expect(packetCatalog(COMMANDS.filter((command) => command.name !== 'next')).map((row) => row.command)).not.toContain(
    'ia next',
  );
  expect(COMMANDS.filter((command) => command.catalog === undefined).map((command) => command.name)).toEqual([
    'format',
    'inspect',
    'vocabulary',
    'pack',
    'floor',
    'install',
    'adopt',
    'update',
    'remove',
    'restore',
    'recover',
    'workspaces',
    'kit',
    'doctor',
    'host',
    'versions',
    'kb',
  ]);
});
