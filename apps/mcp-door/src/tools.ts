import { MACHINE_PROTOCOL, MENTION_LIMIT, REQUEST_TEXT_LIMIT } from '@inventarch/runtime';
import { KB_OPERATIONS } from '@inventarch/kb/protocol';
import type { JsonSchema } from '@inventarch/runtime';
import { LIMITS } from './vocabulary.js';
import { METHOD_TOOLS } from './method.js';
import { RESOLVE_INTENT_TOOL } from './resolver.js';

const text = { type: 'string' };
const object = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
/** M04a: ia_context's transport-only option. protocol.ts strips it before the Door sees the request. */
const FORMAT = {
  enum: ['full', 'compact'],
  description:
    'Default full preserves the complete diagnostic packet. Compact retains all delivered content, citations, conditions and graph evidence while summarizing budget/disqualification omissions.',
};
const withFormat = (schema: JsonSchema): JsonSchema => ({
  ...schema,
  properties: { ...(schema['properties'] as Record<string, unknown>), format: FORMAT },
});
/**
 * A token can expire while the server runs (database D08c), which the frozen version 1 rows cannot say. So the tools do:
 * in full on the one that issues tokens, and in brief on every `within`, where a client chooses what to pass.
 */
const EXPIRY =
  'A token can expire while the server runs: once 4,096 newer scopes are issued or read before it is read again, it refuses and reads nothing. Call ia_scope for a new one, with the same narrowing.';
const WITHIN_EXPIRY =
  'It can expire: on IA-DB-STALE, or IA-KB-SCOPE-UNAVAILABLE from an ia_kb tool, call ia_scope for a new one.';
/**
 * The bounds the runtime holds context and select text to (runtime `REQUEST_TEXT_LIMIT` and `MENTION_LIMIT`), which the
 * frozen version 1 rows cannot state: said on the text parameter of the two tools that take it.
 */
const TEXT_BOUNDS = `At most ${REQUEST_TEXT_LIMIT.toLocaleString('en-US')} UTF-16 code units and ${MENTION_LIMIT.toLocaleString('en-US')} mentions; a longer text, or one with more mentions, refuses IA-RUNTIME-REQUEST-INVALID.`;
/** A schema with `note` after the description of its `param` parameter; one without that parameter is kept as it is. */
const withNote =
  (param: string, note: string) =>
  (schema: JsonSchema): JsonSchema => {
    const properties = schema['properties'] as Record<string, JsonSchema>,
      value = properties[param];
    if (value === undefined) return schema;
    return {
      ...schema,
      properties: { ...properties, [param]: { ...value, description: `${String(value['description'])} ${note}` } },
    };
  };
const withTextBounds = withNote('text', TEXT_BOUNDS),
  withExpiry = withNote('within', WITHIN_EXPIRY);
/**
 * #385: through a token bound to another phase than the key's, position reads at the key's phase (runtime's R14, R15,
 * R19 token phase addendum), while a read through the same token reads at the token's own phase. So that read refuses a
 * record the key's phase admits and the token's does not, and reads another occurrence of one whose occurrence changes
 * with the phase. The table's row keeps v3.8.1's text, so the tool says how to read what the body names.
 */
const POSITION_FOLLOW_UP =
  "A token bound to another phase than the key's is read at the key's phase, while ia_read through that token reads at the token's own phase: it refuses a record that the key's phase admits and the token's does not (IA-RUNTIME-READ-UNADMITTED), and for a record whose occurrence changes with the phase it reads the occurrence in force at the token's phase, not the one the body names. To read what the body names, call ia_scope with within set to that token and phase set to body.key.phase, then pass the token it returns to ia_read: issued within the first token, it keeps that token's root and identity narrowing. A token bound to no phase, as when within is omitted, gives the records a body loads after its seat, reserves and applies by word as the key's phase holds them too, while ia_read through it reads the highest-band occurrence at any phase, so for such a record whose occurrence changes with the phase it can read another one: read it the same way, omitting within if you passed none.";
/**
 * The door operations whose row names a tool, described once in @inventarch/runtime's MACHINE_PROTOCOL (runtime R12):
 * the eight of version 1 (report is CLI-only), and read, next and position, which version 2 adds.
 */
const served = MACHINE_PROTOCOL.operations.flatMap((operation) =>
  operation.mcp === null
    ? []
    : [
        {
          name: operation.mcp,
          operation: operation.name,
          description:
            operation.name === 'context'
              ? `${operation.description} Prefer format=compact for model context; full includes per-record omission diagnostics.`
              : operation.name === 'scope'
                ? `${operation.description} ${EXPIRY}`
                : operation.name === 'position'
                  ? `${operation.description} ${POSITION_FOLLOW_UP}`
                  : operation.description,
          inputSchema:
            operation.name === 'context'
              ? withTextBounds(withFormat(operation.params))
              : operation.name === 'select'
                ? withTextBounds(operation.params)
                : operation.params,
        },
      ],
);
/** M04c: the one tool no door operation backs, so it is described here rather than in the table. */
const vocabulary = {
  name: 'ia_vocabulary',
  operation: 'vocabulary',
  description:
    'Look up the public IA words, their schemas and fields from the catalogue shipped with this server (the one `ia vocabulary` reads). It reads no workspace records and takes no scope token. Omit word to list; schema=true adds fields and relationships.',
  inputSchema: object({
    word: { ...text, maxLength: LIMITS.word, description: 'One word, with or without @; an unknown word refuses.' },
    domain: {
      type: 'array',
      items: { ...text, maxLength: LIMITS.word },
      maxItems: LIMITS.filters,
      description: 'Owning systems to keep.',
    },
    kind: {
      type: 'array',
      items: { ...text, maxLength: LIMITS.word },
      maxItems: LIMITS.filters,
      description: 'Record kinds to keep.',
    },
    search: {
      ...text,
      maxLength: LIMITS.search,
      description: 'Case-insensitive substring of the word or its description.',
    },
    schema: {
      type: 'boolean',
      description:
        "Include each schema's sections, fields and relationships; default false returns name, path and closed only.",
    },
  }),
};
const definitions = [
  ...served,
  vocabulary,
  ...KB_OPERATIONS.map((row) => ({
    name: 'ia_kb_' + row.name,
    operation: 'kb:' + row.name,
    description: row.description,
    inputSchema: row.inputSchema,
  })),
];
/** The eighteen read tools (seventeen scoped/vocabulary/KB tools plus `ia_resolve_intent`), then the three method tools. */
export const TOOLS = [
  ...definitions.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema: withExpiry(inputSchema),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  })),
  {
    name: RESOLVE_INTENT_TOOL.name,
    description: RESOLVE_INTENT_TOOL.description,
    inputSchema: RESOLVE_INTENT_TOOL.inputSchema,
    annotations: RESOLVE_INTENT_TOOL.annotations,
  },
  ...METHOD_TOOLS.map(({ name, description, inputSchema, annotations }) => ({
    name,
    description,
    inputSchema: withExpiry(inputSchema),
    annotations,
  })),
];
export const OPERATIONS = new Map<string, string>([
  ...definitions.map(({ name, operation }) => [name, operation] as const),
  [RESOLVE_INTENT_TOOL.name, RESOLVE_INTENT_TOOL.operation] as const,
  ...METHOD_TOOLS.map(({ name, operation }) => [name, operation] as const),
]);
