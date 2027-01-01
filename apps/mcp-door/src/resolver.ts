/**
 * MCP door read-only intent resolution tool (`ia_resolve_intent`, `inventarch/ia#446`).
 *
 * - Pure read-only discovery across `<IA home>/workspace-locations.json` plus an initialized launch root.
 * - Never writes workspace files, session logs, or task pins; never calls a model.
 * - Defaults to suggestion-only mode (`autoSelectEnabled: false`).
 * - Emits privacy-safe traces containing only the SHA-256 request digest and aggregate counts (never raw
 *   request text or private workspace card prose).
 */
import { resolve } from 'node:path';
import { ANALYSIS_LIMITS, REQUEST_TEXT_LIMIT } from '@inventarch/runtime';
import { iaHome, realWorkspaceRoot } from '@inventarch/runtime/method';
import { loadRegisteredCards, readAliasStore, resolveIntent, sanitizeDisplayText } from '@inventarch/runtime/resolver';
import type { IntentTraceEvent } from '@inventarch/runtime/resolver';

export interface ResolverHost {
  readonly root: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Default `false` (suggestion-only mode). */
  readonly autoSelectEnabled?: boolean;
  /** Optional observer receiving privacy-safe `IntentTraceEvent` metadata (zero raw text or card prose). */
  readonly onTrace?: (trace: IntentTraceEvent) => void;
}

type ToolResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly value: unknown };

export const RESOLVE_INTENT_TOOL = {
  name: 'ia_resolve_intent',
  operation: 'resolve-intent',
  description:
    'Resolve a plain-language request to the visible registered workspace(s) and work-kind(s) that own it. Read-only discovery: returns resolved, ask, none, or multiple with up to five visible candidates, defaults to suggestion-only mode (autoSelectEnabled: false), never calls a model, never transfers a task pin, and grants no execution authority. Incomplete coverage always returns ask with no targets. Each destination must revalidate scope, mandate, and binding before acting.',
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        minLength: 1,
        maxLength: REQUEST_TEXT_LIMIT,
        description: `Plain-language request to route (1 to ${REQUEST_TEXT_LIMIT.toLocaleString('en-US')} UTF-16 code units). Treated strictly as untrusted input and never logged raw in shared traces.`,
      },
      currentPath: {
        type: 'string',
        maxLength: 4096,
        description:
          'Optional file or directory path currently in focus. Triggers parent/child overlap disambiguation when multiple workspaces cover it, and serves as weak context when exactly one workspace covers it and the query lacks semantic signal.',
      },
      maxSuggestions: {
        type: 'integer',
        minimum: 1,
        maximum: 5,
        description: 'Maximum visible alternatives to return (default and cap: 5).',
      },
    },
    required: ['text'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

const ALLOWED_KEYS = ['text', 'currentPath', 'maxSuggestions'] as const;

class RequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RequestError';
  }
}

function safeLaunchRoot(root: string): string {
  try {
    return realWorkspaceRoot(root);
  } catch {
    return resolve(root);
  }
}

export class ResolverTools {
  readonly #host: ResolverHost;
  constructor(host: ResolverHost) {
    this.#host = host;
  }
  get #env(): NodeJS.ProcessEnv {
    return this.#host.env ?? process.env;
  }
  call(input: unknown): ToolResult {
    try {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new RequestError('IA-RUNTIME-REQUEST-INVALID', 'ia_resolve_intent arguments must be an object');
      }
      const args = input as Record<string, unknown>;
      for (const key of Object.keys(args)) {
        if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
          throw new RequestError(
            'IA-RUNTIME-REQUEST-INVALID',
            `Unknown argument '${key}'; admitted: ${ALLOWED_KEYS.join(', ')}`,
          );
        }
      }
      const text = args['text'];
      if (typeof text !== 'string' || text.trim().length === 0) {
        throw new RequestError('IA-RUNTIME-REQUEST-INVALID', 'text must be a non-empty string');
      }
      if (text.length > REQUEST_TEXT_LIMIT) {
        throw new RequestError(
          'IA-RUNTIME-REQUEST-INVALID',
          `text is ${text.length} UTF-16 code units; send at most ${REQUEST_TEXT_LIMIT}`,
        );
      }
      const currentPath = args['currentPath'];
      if (
        currentPath !== undefined &&
        (typeof currentPath !== 'string' || currentPath.length === 0 || currentPath.length > 4096)
      ) {
        throw new RequestError('IA-RUNTIME-REQUEST-INVALID', 'currentPath must be a string of 1 to 4096 characters');
      }
      const maxSuggestions = args['maxSuggestions'];
      if (
        maxSuggestions !== undefined &&
        (typeof maxSuggestions !== 'number' ||
          !Number.isSafeInteger(maxSuggestions) ||
          maxSuggestions < 1 ||
          maxSuggestions > 5)
      ) {
        throw new RequestError('IA-RUNTIME-REQUEST-INVALID', 'maxSuggestions must be an integer between 1 and 5');
      }

      const home = iaHome(this.#env);
      const aliasStore = readAliasStore(home);
      const launchRoot = safeLaunchRoot(this.#host.root);
      const scopedCards = loadRegisteredCards(home, {
        launchRoot,
        aliasRevision: aliasStore.revision,
        limits: ANALYSIS_LIMITS,
      });

      const { response, trace } = resolveIntent(
        {
          text,
          ...(currentPath === undefined ? {} : { currentPath }),
          launchRoot,
          ...(maxSuggestions === undefined ? {} : { maxSuggestions }),
        },
        scopedCards,
        {
          aliases: aliasStore.aliases,
          autoSelectEnabled: this.#host.autoSelectEnabled ?? false,
        },
      );
      this.#host.onTrace?.(trace);
      // Failed registrations can carry private local labels. Leave repair details
      // to the local registry CLI, including in the MCP text representation.
      const launchContext =
        !response.scopeComplete && response.launchContext?.workspaceId === null ? null : response.launchContext;
      return { ok: true, value: { ...response, launchContext, unreadableWorkspaces: [] } };
    } catch (error) {
      const code =
        error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'IA-CORE-ERROR';
      // Store parse errors can include local paths, registered IDs and JSON fragments.
      const message =
        error instanceof RequestError
          ? (sanitizeDisplayText(error.message, 512) ?? 'Invalid resolver request')
          : 'Intent resolution failed. Check the local workspace registry and personal aliases, then retry.';
      return {
        ok: false,
        value: {
          version: 1,
          ok: false,
          error: { code, message },
        },
      };
    }
  }
}
