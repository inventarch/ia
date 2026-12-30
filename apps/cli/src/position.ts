/**
 * `ia position`: the position body for a scope key (runtime R14 to R17).
 *
 * The consumer verb over the runtime's `position`: body(K) for the scope key the flags name, its digest and the host
 * note. No flag names K0, the repository's workspace with its pointers and tallies only; a key naming any part takes
 * the runtime's defaults for the others (`normalizeScopeKey`). This verb prints the key used and the capture's
 * freshness, then the body's sections and its two widening keys as `ia position` commands, or with `--json` what the
 * Door's `position` operation returns. It is that operation as a consumer verb beside the frozen `ia scope` route,
 * never a machine route, and its key is read from closed flags only, so no request text reaches it.
 *
 * The workspace opens as every read verb opens it, without the db cache, and the position is read through the
 * whole-workspace scope, whose body also names the admission findings on loaded records (db PT5). Nothing is written:
 * a position needs no capture, whose state is only the note's freshness.
 */
import {
  COORDINATE_DOMAINS,
  RuntimeError,
  SCOPE_KEY_CAPS,
  normalizeScopeKey,
  parseLocator,
  position,
  validateWorkKindSelector,
} from '@inventarch/runtime';
import type {
  LoadedEntry,
  PointerTally,
  PositionOutput,
  PositionRecord,
  PositionVia,
  ScopeKey,
  SeatedWorkContext,
  WorkKindView,
  WorkspacePurposeView,
} from '@inventarch/runtime';
import { scopeKeyTextParts } from '@inventarch/runtime/internal/scope-key';
import type { Context, Result } from './consumer.js';
import { Refusal, requireRoot, respell } from './consumer.js';
import type { Capabilities, Token } from './render.js';
import {
  atom,
  document,
  entry,
  headerLine,
  quote,
  safeRootAdvice,
  remedyWords,
  sectionLabel,
  terminalSafe,
  truncateDigest,
  words,
} from './render.js';
import { openSession } from './session.js';

export function positionEnvelope(output: PositionOutput): unknown {
  return { version: 1, ok: true, body: output.body, digest: output.digest, hostNote: output.hostNote };
}

/**
 * The partial key the flags name, each part as given, so the runtime checks its closed sets and caps and names the
 * command to run when one is outside them. A seat that spells a canonical identity is a record; any other is a
 * workspace path (`./` makes a path that would read as an identity one). A depth or budget of digits is its number;
 * any other text is passed on for the runtime to refuse.
 */
function partialKey(args: Context['args']): Partial<ScopeKey> {
  const seat = args.value('seat'),
    integer = (name: string): unknown => {
      const value = args.value(name);
      return value === undefined || !/^[0-9]+$/.test(value) ? value : Number(value);
    };
  const parts: Record<string, unknown> = {
    seat: seat === undefined ? undefined : parseLocator(seat)?.form === 'identity' ? seat : { path: seat },
    shape: args.value('shape'),
    phase: args.value('phase'),
    depth: integer('depth'),
    budget: integer('budget'),
    word: args.value('word'),
    primitive: args.value('primitive'),
  };
  return Object.fromEntries(Object.entries(parts).filter(([, value]) => value !== undefined)) as Partial<ScopeKey>;
}

/** A location as `--seat` and this output spell it: the workspace root `''` as `.`. */
const spelled = (path: string): string => (path === '' ? '.' : path);
/** A key's seat as `--seat` spells it: a location `''` as `.`, and a path that would read as an identity with `./`. */
function seatFlag(seat: ScopeKey['seat']): string | undefined {
  if (seat === undefined || typeof seat === 'string') return seat;
  const path = spelled(seat.path);
  return parseLocator(path)?.form === 'identity' ? `./${path}` : path;
}
/** The `ia position` command for a key, every part spelled so it runs as the key it names, with the invocation's root. */
function positionCommand(key: Partial<ScopeKey>, rooted: string, seat = seatFlag(key.seat)): string {
  return (
    [
      'ia position',
      ...(seat === undefined ? [] : [`--seat ${quote(seat)}`]),
      ...(['shape', 'phase', 'depth', 'budget', 'word', 'primitive'] as const).flatMap((part) =>
        key[part] === undefined ? [] : [`--${part} ${quote(String(key[part]))}`],
      ),
    ].join(' ') + rooted
  );
}

/** The rule db D02b declares a location at a record by. */
const DECLARED = {
  system: 'its system folder',
  root: 'a root it declares',
  repository: "the repository's own @workspace",
} as const;
/** How an entry was first reached, in words: the row or field from its side, or its composition class. */
function viaText(via: PositionVia | undefined): string {
  if (via === undefined) return 'the seat';
  switch (via.by) {
    case 'row':
      return `${via.spelling} row from ${via.from}, declared by ${via.declaredBy}`;
    case 'field':
      return via.direction === 'out' ? `${via.field} of ${via.from}` : `its ${via.field} names ${via.from}`;
    case 'membership':
      return `captured under ${via.root === '' ? 'the workspace root' : via.root}`;
    case 'word':
      return `word member of ${via.system}`;
    case 'claim':
      return `claims it by ${via.matches.map((match) => `${match.field} ${match.selection}`).join(', ')}`;
    case 'declared-at':
      return via.rule === 'shared'
        ? 'one of the workspaces that declare the shared root it lies under'
        : `the record it is declared at, by ${DECLARED[via.rule]}`;
    case 'subject':
      return `${via.label}: ${via.matches.map((match) => `${match.field} ${match.value} (${match.record})`).join(', ')}`;
  }
}
/** One record entry: its identity, then its word, owner system, band, hop and reach, then its steward. */
const recordFacts = (record: PositionRecord & { readonly workspace?: string }): readonly (readonly Token[])[] => [
  [atom(record.identity, 'cyan', 0)],
  words(`@${record.word} of ${record.system}, band ${record.band}, hop ${record.hop}, ${viaText(record.via)}`, 'dim'),
  ...(record.steward === undefined ? [] : [[atom('steward', 'dim', 0), atom(record.steward, 'cyan', 2)]]),
  ...(record.workspace === undefined ? [] : [[atom('in workspace', 'dim', 0), atom(record.workspace, 'cyan', 2)]]),
];
/** The groups a delivered entry waits on, when its activation names an axis the key cannot bind; else nothing. */
const conditionFacts = (delivered: { readonly activation?: string }): readonly (readonly Token[])[] =>
  delivered.activation === undefined
    ? []
    : [[atom('applies only when', 'yellow', 0), ...words(delivered.activation, null, 2)]];
/** A delivered record's entry, then the groups it waits on. */
const deliveredFacts = (record: PositionRecord & { readonly activation?: string }): readonly (readonly Token[])[] => [
  ...recordFacts(record),
  ...conditionFacts(record),
];
const loadedFacts = (loaded: LoadedEntry): readonly (readonly Token[])[] =>
  'identity' in loaded
    ? deliveredFacts(loaded)
    : [
        [atom(spelled(loaded.path), 'cyan', 0)],
        words('a location, not a record', 'dim'),
        // A root several workspaces declare belongs to each: every declarer is named, none chosen as the seat.
        ...(loaded.declarers === undefined
          ? []
          : [
              [
                atom('shared by', 'dim', 0),
                ...loaded.declarers.map((declarer, index) => atom(declarer, 'cyan', index === 0 ? 2 : 1)),
              ],
            ]),
      ];

const SCOPE_ONLY_NOTE = '(this scope only; not checked for errors)';

const workKindFacts = (wk: WorkKindView): readonly (readonly Token[])[] => {
  const readsParts = [
    ...(wk.knowledge.reads.length === 0 ? [] : [`words [${wk.knowledge.reads.join(', ')}]`]),
    ...(wk.knowledge.readRefs.length === 0 ? [] : [`refs [${wk.knowledge.readRefs.join(', ')}]`]),
    ...(wk.knowledge.readSources.length === 0 ? [] : [`sources [${wk.knowledge.readSources.join(', ')}]`]),
  ];
  const keepsParts = [
    ...(wk.knowledge.keeps.length === 0 ? [] : [`words [${wk.knowledge.keeps.join(', ')}]`]),
    ...(wk.knowledge.keepRefs.length === 0 ? [] : [`refs [${wk.knowledge.keepRefs.join(', ')}]`]),
    ...(wk.knowledge.keepSources.length === 0 ? [] : [`sources [${wk.knowledge.keepSources.join(', ')}]`]),
  ];
  const deliveryText =
    wk.delivery.kind === 'words'
      ? `words [${wk.delivery.words.join(', ')}]`
      : `artifact ${wk.delivery.artifactType} (${wk.delivery.artifactSet})`;
  const statusFacts: (readonly Token[])[] =
    wk.status === 'unknown'
      ? [
          [
            atom('status', 'yellow', 0),
            ...words(
              wk.scopeComplete
                ? 'unknown (invalid workspace revision)'
                : `unknown (invalid workspace revision) ${SCOPE_ONLY_NOTE}`,
              'dim',
              2,
            ),
          ],
        ]
      : !wk.scopeComplete
        ? [
            [
              atom('status', 'yellow', 0),
              ...words(
                `${wk.retired ? `retired (superseded by ${wk.supersededBy})` : 'active'} ${SCOPE_ONLY_NOTE}`,
                'dim',
                2,
              ),
            ],
          ]
        : wk.retired && wk.supersededBy !== undefined
          ? [[atom('retired', 'yellow', 0), ...words(`superseded by ${wk.supersededBy}`, 'dim', 2)]]
          : [];
  return [
    [atom(wk.shorthand, 'cyan', 0), atom(wk.id, 'dim', 2)],
    words(wk.transforms),
    ...(wk.answers === '' ? [] : [[atom('answers', 'dim', 0), ...words(wk.answers, null, 2)]]),
    [atom('reads', 'dim', 0), ...words(readsParts.length === 0 ? 'none' : readsParts.join('; '), null, 2)],
    [atom('keeps', 'dim', 0), ...words(keepsParts.length === 0 ? 'none' : keepsParts.join('; '), null, 2)],
    [atom('delivery', 'dim', 0), ...words(`${deliveryText} -> ${wk.destination}`, null, 2)],
    [atom('acceptance', 'dim', 0), ...words(wk.acceptance, null, 2)],
    ...(wk.supersedes === undefined ? [] : [[atom('supersedes', 'dim', 0), atom(wk.supersedes, 'cyan', 2)]]),
    ...statusFacts,
  ];
};

const workspacePurposeBlocks = (wp: WorkspacePurposeView, caps: Capabilities): readonly (readonly string[])[] => {
  const statusLabel = wp.scopeComplete ? `status ${wp.status}` : `status ${wp.status} ${SCOPE_ONLY_NOTE}`;
  const purposeLines: (readonly Token[])[] = [
    [
      atom(wp.workspace, 'cyan', 0),
      atom(statusLabel, wp.status === 'invalid-revision' || !wp.scopeComplete ? 'yellow' : 'dim', 2),
    ],
    ...(wp.purpose === undefined
      ? [words('No purpose section authored.', 'dim')]
      : [
          [
            atom('says', 'dim', 0),
            ...words(
              wp.placeholder ? `${wp.purpose.says} (placeholder)` : wp.purpose.says,
              wp.placeholder ? 'yellow' : null,
              2,
            ),
          ],
          ...(wp.purpose.selectWhen === undefined
            ? []
            : [[atom('select-when', 'dim', 0), ...words(wp.purpose.selectWhen, null, 2)]]),
          ...(wp.purpose.avoidWhen === undefined
            ? []
            : [[atom('avoid-when', 'dim', 0), ...words(wp.purpose.avoidWhen, null, 2)]]),
        ]),
    ...(wp.decides.length === 0 ? [] : [[atom('decides', 'dim', 0), ...words(wp.decides.join('; '), null, 2)]]),
  ];
  const blocks: (readonly string[])[] = [
    [sectionLabel('Workspace purpose', caps), ...entry(purposeLines, { depth: 1, symbol: 'info' }, caps)],
  ];
  if (wp.status === 'invalid-revision') {
    blocks.push(
      section(
        'Work kinds (withheld: invalid workspace revision)',
        wp.invalidFindings ?? [],
        (finding) => [
          [atom(`${finding.path}:${finding.line}`, 'yellow', 0), atom(finding.code, 'dim', 2)],
          words(finding.message),
        ],
        'Work-kind discovery withheld until workspace admission errors are repaired.',
        caps,
      ),
    );
  } else {
    if (wp.workKinds.length > 0) {
      blocks.push([
        ...section('Work kinds', wp.workKinds, workKindFacts, 'No active work kind.', caps),
        ...(wp.truncatedWorkKinds !== undefined && wp.truncatedWorkKinds > 0
          ? entry(
              [
                words(
                  `... and ${wp.truncatedWorkKinds} more active work kinds (${wp.workKinds.length + wp.truncatedWorkKinds} total; run "ia read ${wp.workspace}" to view all).`,
                  'dim',
                ),
              ],
              { depth: 1, symbol: 'info' },
              caps,
            )
          : []),
      ]);
    }
    if (wp.retiredWorkKinds.length > 0) {
      blocks.push([
        ...section(
          'Retired work kinds',
          wp.retiredWorkKinds,
          (wk) => [
            [atom(wk.shorthand, 'dim', 0), atom(wk.id, 'dim', 2)],
            words(`superseded by ${wk.supersededBy ?? 'unknown'}`, 'dim'),
          ],
          '',
          caps,
        ),
        ...(wp.truncatedRetiredWorkKinds !== undefined && wp.truncatedRetiredWorkKinds > 0
          ? entry(
              [
                words(
                  `... and ${wp.truncatedRetiredWorkKinds} more retired work kinds (${wp.retiredWorkKinds.length + wp.truncatedRetiredWorkKinds} total).`,
                  'dim',
                ),
              ],
              { depth: 1, symbol: 'info' },
              caps,
            )
          : []),
      ]);
    }
  }
  return blocks;
};

const workContextBlocks = (ctx: SeatedWorkContext, caps: Capabilities): readonly (readonly string[])[] => {
  const keepsParts = [
    ...(ctx.keeps.words.length === 0 ? [] : [`words [${ctx.keeps.words.join(', ')}]`]),
    ...(ctx.keeps.refs.length === 0 ? [] : [`refs [${ctx.keeps.refs.join(', ')}]`]),
    ...(ctx.keeps.sources.length === 0 ? [] : [`sources [${ctx.keeps.sources.join(', ')}]`]),
  ];
  const deliveryText =
    ctx.delivery.kind === 'words'
      ? `words [${ctx.delivery.words.join(', ')}]`
      : `artifact ${ctx.delivery.artifactType} (${ctx.delivery.artifactSet})`;
  const authSummary: string[] = [];
  if (ctx.authority.admissionRefused) {
    authSummary.push(`admission refused: ${ctx.authority.notice ?? 'mandate admission failed'}`);
  } else if (!ctx.authority.scopeComplete) {
    authSummary.push(ctx.authority.notice ?? 'not checked in this scope');
  } else if (ctx.authority.mandates.length === 0) {
    authSummary.push(ctx.authority.notice ?? 'no governing mandate');
  } else if (ctx.authority.byParticipant.length > 1) {
    for (const part of ctx.authority.byParticipant) {
      const details = [
        ...(part.allowedMoves === undefined ? ['moves unrestricted'] : [`moves [${part.allowedMoves.join(', ')}]`]),
        ...(part.allowedWords === undefined ? [] : [`words [${part.allowedWords.join(', ')}]`]),
        ...(part.excludedWords.length === 0 ? [] : [`excluded [${part.excludedWords.join(', ')}]`]),
      ];
      authSummary.push(`${part.participant}: ${details.join(', ')}`);
    }
  } else {
    authSummary.push(`mandates [${ctx.authority.mandates.join(', ')}]`);
    if (ctx.authority.allowedMoves !== undefined) authSummary.push(`moves [${ctx.authority.allowedMoves.join(', ')}]`);
    if (ctx.authority.allowedWords !== undefined) authSummary.push(`words [${ctx.authority.allowedWords.join(', ')}]`);
    if (ctx.authority.excludedWords.length > 0)
      authSummary.push(`excluded [${ctx.authority.excludedWords.join(', ')}]`);
    if (ctx.authority.covers.length > 0) authSummary.push(`covers [${ctx.authority.covers.join(', ')}]`);
  }
  const capText =
    ctx.capability.availability === 'unbound'
      ? 'unbound'
      : `${ctx.capability.availability}${ctx.capability.capabilityIdentity === undefined ? '' : ` (${ctx.capability.capabilityIdentity})`}`;

  const summaryLines: (readonly Token[])[] = [
    [atom(ctx.workKind.shorthand, 'cyan', 0), atom(ctx.workKind.identity, 'dim', 2)],
    [atom('keeps', 'dim', 0), ...words(keepsParts.length === 0 ? 'none' : keepsParts.join('; '), null, 2)],
    [atom('delivery', 'dim', 0), ...words(`${deliveryText} -> ${ctx.delivery.destination}`, null, 2)],
    [atom('acceptance', 'dim', 0), ...words(ctx.delivery.acceptance, null, 2)],
    [
      atom('authority', 'dim', 0),
      ...words(
        authSummary.join('; '),
        ctx.authority.admissionRefused || !ctx.authority.scopeComplete ? 'yellow' : null,
        2,
      ),
    ],
    [atom('capability', 'dim', 0), ...words(capText, null, 2)],
    [atom('mode', 'dim', 0), ...words('read-only packet: no capability executed and no delivery recorded', 'dim', 2)],
  ];
  const blocks: (readonly string[])[] = [
    [sectionLabel('Work context', caps), ...entry(summaryLines, { depth: 1, symbol: 'info' }, caps)],
    section(
      'Work context knowledge',
      ctx.knowledge.resolved,
      (item) => {
        const standing = [
          ...(item.maturity === undefined ? [] : [item.maturity]),
          ...(item.basisProvisional === true
            ? ['basis provisional']
            : item.basisProvisional === 'unknown'
              ? ['basis standing not checked in this scope']
              : []),
        ];
        return [
          [
            atom(item.identity, 'cyan', 0),
            ...(standing.length === 0
              ? []
              : [atom(standing.join(', '), item.basisProvisional !== false ? 'yellow' : 'dim', 2)]),
          ],
          words(`@${item.word}, via ${item.via}, ${item.sourcePath}`, 'dim'),
        ];
      },
      'No resolved knowledge record.',
      caps,
    ),
  ];
  if (ctx.knowledge.truncated) {
    blocks.push(
      entry(
        [words(`${ctx.knowledge.omittedCount} additional knowledge record(s) omitted from packet.`, 'yellow')],
        { depth: 1, symbol: 'info' },
        caps,
      ),
    );
  }
  if (ctx.knowledge.unresolvedRefs.length > 0) {
    blocks.push(
      entry(
        [[atom('unresolved read-refs', 'yellow', 0), ...words(ctx.knowledge.unresolvedRefs.join(', '), null, 2)]],
        { depth: 1, symbol: 'info' },
        caps,
      ),
    );
  }
  if (ctx.knowledge.unmatchedReadSources !== undefined && ctx.knowledge.unmatchedReadSources.length > 0) {
    blocks.push(
      entry(
        [
          [
            atom('unmatched read-sources', 'yellow', 0),
            ...words(ctx.knowledge.unmatchedReadSources.join(', '), null, 2),
          ],
        ],
        { depth: 1, symbol: 'info' },
        caps,
      ),
    );
  }
  return blocks;
};

/** One section: its label and an entry per item, or one dim line when it is empty. */
function section<T>(
  label: string,
  items: readonly T[],
  facts: (item: T) => readonly (readonly Token[])[],
  empty: string,
  caps: Capabilities,
): readonly string[] {
  return [
    sectionLabel(label, caps),
    ...(items.length === 0
      ? entry([words(empty, 'dim')], { depth: 1 }, caps)
      : items.flatMap((item) => entry(facts(item), { depth: 1, symbol: 'info' }, caps))),
  ];
}
/** One tally line: the owner system, the count and what it counts, then that system's steward. */
const tallyText = (
  tally: { readonly system: string; readonly count: number; readonly steward?: string },
  what: string,
) => `${tally.system}: ${tally.count} ${what}${tally.steward === undefined ? '' : `, steward ${tally.steward}`}`;
/** A pointer or applies-by-word tally: the records past the listed ones of one word and owner system. */
const moreFacts = (tally: PointerTally): readonly (readonly Token[])[] => [
  words(tallyText(tally, `more @${tally.word}`)),
];

/** The key as the note names it: each part, the seat as the caller spelled it or the repository's workspace. */
function keyText(key: ScopeKey): string {
  return scopeKeyTextParts(key).join(', ');
}

/**
 * The key used and the capture's freshness; the loaded records, the pointers and their tallies; the rules and playbooks
 * that apply by word, with their tallies, and the playbook cells; the rules reserved outside the budget; the records
 * left out by activation, when there are any; the mandates; the frontier; the unknowns; then the two widening keys as
 * `ia position` commands, with the root this invocation gave: one hop deeper (absent at depth 2), and the re-seat at
 * any pointer or applies-by-word entry. A loaded record, applies-by-word entry, cell or rule whose activation waits on
 * an axis the key cannot bind says so under its entry, `applies only when` and the groups it waits on. Every string of
 * the output, what a source authored (cell text, a finding's message, identities and paths) included, is escaped by
 * `terminalSafe` before it is laid out, so no terminal control reaches the terminal; `--json` prints the output as is.
 */
export function renderPosition(output: PositionOutput, caps: Capabilities, rooted = '', supplied?: string): string {
  const { body, digest, hostNote } = terminalSafe(output),
    seated = body.seat.identity ?? spelled(body.seat.path ?? '');
  const freshness =
    hostNote.freshness === 'stale'
      ? `stale: the capture is at authored revision ${truncateDigest(hostNote.capturedRevision ?? '', caps.ascii)}; run "ia capture${rooted}" to capture this one`
      : hostNote.freshness === 'current'
        ? 'current: the capture is at this authored revision'
        : 'no-capture: no capture is written; the body reads the live admitted revision';
  const counts = body.counts;
  const widening: (readonly Token[])[] = [
    ...(body.widening.deeper === undefined
      ? []
      : [
          remedyWords(
            safeRootAdvice(`Run "${positionCommand(body.widening.deeper, rooted)}" for one hop deeper.`, [supplied]),
          ),
        ]),
    remedyWords(
      safeRootAdvice(
        `Run "${positionCommand(body.widening.reseat, rooted, '<identity>')}" with a pointer's or an applies-by-word entry's identity to re-seat there.`,
        [supplied],
      ),
    ),
  ];
  return document(
    [
      headerLine(
        'Position',
        seated,
        [{ text: `revision ${truncateDigest(body.revision, caps.ascii)}`, column: 50 }],
        caps,
      ),
      entry(
        [
          [atom('key', 'dim', 0), ...words(keyText(hostNote.key), null, 2)],
          [atom('freshness', 'dim', 0), ...words(safeRootAdvice(freshness, [supplied]), null, 2)],
          [atom('digest', 'dim', 0), atom(`sha256 ${truncateDigest(digest, caps.ascii)}`, null, 2)],
          words(
            `${counts.loaded} loaded of ${counts.seeds} seeds and ${counts.composition} composition, ${counts.truncatedLoaded} past the budget; ${counts.rules} rules, ${counts.pointers} pointers, ${counts.appliesByWord} applying by word, ${counts.frontier} frontier`,
            'dim',
          ),
        ],
        { depth: 1, symbol: 'info' },
        caps,
      ),
      section('Loaded', body.loaded, loadedFacts, 'Nothing is loaded.', caps),
      ...(body.workKind === undefined ? [] : [section('Work kind', [body.workKind], workKindFacts, '', caps)]),
      ...(body.workContext === undefined ? [] : workContextBlocks(body.workContext, caps)),
      ...(body.workspacePurpose === undefined ? [] : workspacePurposeBlocks(body.workspacePurpose, caps)),
      section('Pointers', body.pointers, recordFacts, 'No pointer.', caps),
      ...(body.pointerTallies.length === 0
        ? []
        : [section('Pointer tallies', body.pointerTallies, moreFacts, '', caps)]),
      section(
        'Applies by word (field match, not a row)',
        body.appliesByWord,
        deliveredFacts,
        'No rule or playbook applies by word.',
        caps,
      ),
      ...(body.appliesByWordTallies.length === 0
        ? []
        : [section('Applies-by-word tallies', body.appliesByWordTallies, moreFacts, '', caps)]),
      section(
        'Cells',
        body.cells,
        (cell) => [
          ...('address' in cell
            ? [[atom(cell.address, 'cyan', 0)], words(cell.text)]
            : [[atom(cell.missing, 'cyan', 0)], words(cell.message, 'dim')]),
          ...conditionFacts(cell),
        ],
        'No playbook cell.',
        caps,
      ),
      section('Rules (reserved outside the budget)', body.rules, deliveredFacts, 'No blocking rule.', caps),
      ...(body.omittedRules.length === 0
        ? []
        : [
            section(
              'Left out by activation',
              body.omittedRules,
              (left) => [[atom(left.identity, 'cyan', 0)], words(`@${left.word}: ${left.detail}`, 'dim')],
              '',
              caps,
            ),
          ]),
      section('Mandates', body.mandates, recordFacts, 'No mandate governs the seat.', caps),
      section('Frontier', body.frontier, (t) => [words(tallyText(t, `of kind ${t.kind}`))], 'No frontier.', caps),
      section(
        'Unknowns',
        body.unknowns,
        (unknown) => [
          [atom(unknown.kind, null, 0), ...words(unknown.message, null, 2)],
          ...(unknown.path === undefined
            ? []
            : [[atom(`${unknown.path}${unknown.line === undefined ? '' : `:${unknown.line}`}`, 'dim', 0)]]),
        ],
        'No unknown.',
        caps,
      ),
      widening.flatMap((fact) => entry([fact], { depth: 0, symbol: 'step' }, caps)),
    ],
    { leadingBlank: true },
  );
}

/**
 * The one command after a refusal of the key or of its seat, with the root the invocation gave, which the runtime's own
 * `next` (R14, R15) does not carry. The runtime's `next` names the part it corrects, and this verb names that
 * correction as a command it runs (the same call with the printed closed set): a shape or phase outside its closed set,
 * or a depth or budget past its cap, is this call again with the closed set or the cap in its place; a word the closure
 * does not register is the vocabulary; a seat of another form, one the workspace does not admit, a path outside it and
 * a seat at runtime placement are the position without it, K0, unless that seat is the one K0 takes, which names the
 * overview of what the workspace admits.
 */
function positionNext(error: RuntimeError, context: Pick<Context, 'command' | 'args'>, rooted: string): string {
  const [, , part] = (error.next ?? '').split(' ');
  switch (part) {
    case '--shape':
      return `Run "${respell(context, { options: { shape: [`<${COORDINATE_DOMAINS.shape.join('|')}>`] } })}" with one of the five shapes.`;
    case '--phase':
      return `Run "${respell(context, { options: { phase: [`<${COORDINATE_DOMAINS.phase.join('|')}>`] } })}" with one of the four phases.`;
    case '--primitive':
      return `Run "${respell(context, { options: { primitive: [`<${COORDINATE_DOMAINS.primitive.join('|')}>`] } })}" with one of the six primitives.`;
    case '--depth':
      return `Run "${respell(context, { options: { depth: [String(SCOPE_KEY_CAPS.depth)] } })}" for the deepest position a key admits.`;
    case '--budget':
      return `Run "${respell(context, { options: { budget: [String(SCOPE_KEY_CAPS.budget)] } })}" for the largest budget a key admits.`;
  }
  if (error.next === 'ia vocabulary')
    return 'Run "ia vocabulary" for the words and the systems that own them; the message lists those this workspace registers.';
  if (error.next === 'ia validate')
    return `Run "ia validate${rooted}" to inspect and repair the workspace admission findings.`;
  if (error.next === 'ia inspect') return `Run "ia inspect${rooted}" for the overview of what the workspace admits.`;
  return `Run "ia position${rooted}" for the position of the repository's workspace, K0.`;
}
/**
 * §4: the runtime's refusal with its code and message unchanged. The key's form (its closed sets and caps) is
 * checked before the workspace is read, so its refusal reads nothing and is usage, exit 2; a word or seat the workspace
 * does not answer is exit 1, as `ia inspect` refuses an identity it does not admit, located at the workspace with a
 * seat identity as its identity.
 */
export function positionRefusal(
  error: unknown,
  context: Pick<Context, 'command' | 'args'>,
  root: string | undefined,
): unknown {
  if (!(error instanceof RuntimeError) || error.next === undefined) return error;
  const supplied = context.args.value('root'),
    rooted = supplied === undefined ? '' : ` --root ${quote(supplied)}`,
    seat = partialKey(context.args).seat,
    identity = typeof seat === 'string' ? { identity: seat } : {};
  return new Refusal(
    error.code,
    error.message,
    root === undefined ? 2 : 1,
    root === undefined ? null : { path: root, ...identity },
    positionNext(error, context, rooted),
  );
}

export function runPosition(context: Context): Result {
  const { args, caps, json } = context;
  const partial = partialKey(args);
  const workKind = args.value('work-kind');
  try {
    normalizeScopeKey(partial);
    if (workKind !== undefined) validateWorkKindSelector(workKind);
  } catch (error) {
    throw positionRefusal(error, context, undefined);
  }
  const supplied = args.value('root'),
    rooted = supplied === undefined ? '' : ` --root ${quote(supplied)}`;
  const root = requireRoot(context);
  const session = openSession(root);
  let got: PositionOutput;
  try {
    got = position(
      session.reader,
      session.reader.resolveScope().token,
      partial,
      workKind === undefined ? undefined : { workKind },
    );
  } catch (error) {
    throw positionRefusal(error, context, root);
  } finally {
    session.close();
  }
  return json
    ? { exitCode: 0, stdout: JSON.stringify(positionEnvelope(got)) + '\n', stderr: '' }
    : { exitCode: 0, stdout: renderPosition(got, caps, rooted, supplied), stderr: '' };
}
