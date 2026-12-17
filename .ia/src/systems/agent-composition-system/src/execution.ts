import { COMPLETION_EVALUATOR, manifestDigest, verifyHopManifest } from '@inventarch/agent-system';
import type { Manifest, Profile } from '@inventarch/agent-system';
import { copy, digest } from '@inventarch/session-system';
import type { Json } from '@inventarch/session-system';
import type { CatalogAliases, CompositionCatalog } from './catalog.js';
import { CompositionError } from './compiled.js';
import type { CompiledStamp } from './compile.js';
import { peekStamp } from './plain-format.js';
import type { CompiledHarness } from './compiled.js';

/** Inspect the format of a compiled harness; this does not verify the retained artifact. */
export function compiledStamp(compiled: CompiledHarness): CompiledStamp | undefined {
  return peekStamp(compiled, 'compiled-harness', ['ia.compiled-harness.v1']);
}
function refuse(message: string): never {
  throw new CompositionError({ code: 'IA-COMPOSITION-UNAVAILABLE', message });
}

/** Validate the retained stamp against the exact digested body before using it for execution or replay. */
export function verifyCompiledStamp(compiled: CompiledHarness): CompiledStamp {
  const stamp = compiledStamp(compiled);
  const { digest: expected, ...body } = compiled;
  if (stamp === undefined || digest(body) !== expected) return refuse('Compiled harness digest mismatch');
  return stamp;
}

/** The table of aliases a compilation recorded. */
export function compiledAliases(compiled: CompiledHarness): CatalogAliases {
  // Tables without prototypes: a recorded row's group or name is data, never an object's own machinery.
  const table: Record<string, Record<string, string>> = Object.create(null);
  for (const alias of compiled.provenance.aliases ?? [])
    (table[alias.group] ??= Object.create(null) as Record<string, string>)[alias.from] = alias.to;
  return table as CatalogAliases;
}

/** Explicit P2 bridge. Hosts still verify current executable pins and issue current grants. */
export function executionManifest(compiled: CompiledHarness, catalog: CompositionCatalog): Manifest {
  verifyCompiledStamp(compiled);
  for (const pin of compiled.provenance.installed) {
    const entry = (
      catalog[pin.group as keyof CompositionCatalog] as
        | Record<string, { version: number; digest: string; value: unknown }>
        | undefined
    )?.[pin.id];
    if (!entry || entry.digest !== pin.digest || digest({ version: entry.version, value: entry.value }) !== pin.digest)
      refuse(`Installed contract changed: ${pin.group}:${pin.id}`);
  }
  // A harness that stored a check under the name its record wrote runs the entry that name's alias pinned, and only
  // an evaluator the harness pins runs at all.
  const renamed = new Map(
    (compiled.provenance.aliases ?? []).filter((row) => row.group === 'evaluators').map((row) => [row.from, row.to]),
  );
  const pinned = new Set(
    compiled.provenance.installed.filter((pin) => pin.group === 'evaluators').map((pin) => pin.id),
  );
  const evaluatorOf = (check: string): string => renamed.get(check) ?? check;
  const profiles: Record<string, Profile> = {};
  for (const [id, profile] of Object.entries(compiled.profiles)) {
    profiles[id] = {
      ...copy(profile),
      contract: {
        id: digest(profile),
        ...(profile.review ? { review: copy(profile.review) } : {}),
        ...(profile.requestBytes === undefined ? {} : { requestBytes: profile.requestBytes }),
        mandateContracts: [...profile.mandateContracts],
        inputContracts: copy(profile.inputContracts),
        effects: [...profile.effects],
        limits: copy(profile.limits),
        delegation: copy(profile.delegation),
        checks: profile.checks.map((check) => {
          const installedId = evaluatorOf(check);
          if (!pinned.has(installedId)) return refuse(`Required evaluator is not pinned: ${installedId}`);
          const evaluator = catalog.evaluators[installedId];
          if (!evaluator || !evaluator.value.phases.length)
            return refuse(`Required evaluator unavailable: ${installedId}`);
          return { id: installedId, phases: [...evaluator.value.phases] };
        }),
        completionEvaluator: COMPLETION_EVALUATOR,
        repairAttempts: 1,
        maxAttempts: 2,
      },
    };
  }
  const executable: Omit<Manifest, 'digest'> = {
    version: 1,
    id: compiled.id,
    workspace: compiled.workspace,
    sourceDigest: compiled.sourceDigest,
    profiles,
    operations: copy(compiled.operations),
    reactions: [],
    provenance: { compiled: copy(compiled) as unknown as Json },
  };
  return { ...executable, digest: manifestDigest(executable) };
}

/**
 * Verify an executable manifest against its embedded compiled harness stamp, installed catalog pins,
 * full lowering (or hop-injected lowering), and evaluator phase assignments.
 */
export function verifyExecutionManifest(manifest: Manifest, catalog: CompositionCatalog): CompiledHarness {
  const raw = (manifest.provenance as Record<string, unknown> | undefined)?.['compiled'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return refuse('Missing compiled harness provenance');
  const compiled = raw as CompiledHarness;
  const expectedBase = executionManifest(compiled, catalog);
  if (manifest.version !== 1 || manifest.digest !== manifestDigest(manifest))
    refuse('Execution manifest version/digest mismatch');
  if (
    manifest.provenance !== null &&
    typeof manifest.provenance === 'object' &&
    !Array.isArray(manifest.provenance) &&
    Object.hasOwn(manifest.provenance, 'hopInjection')
  ) {
    const hop = verifyHopManifest(manifest);
    if (hop.parentManifestDigest !== expectedBase.digest)
      return refuse('Hop-injected manifest parent does not match compiled execution manifest');
    for (const [id, expectedProfile] of Object.entries(expectedBase.profiles)) {
      const actualProfile = manifest.profiles[id];
      if (
        !actualProfile?.contract ||
        digest(actualProfile.contract.checks) !== digest(expectedProfile.contract!.checks)
      )
        return refuse(`Profile ${id} evaluator checks or phases differ from catalog`);
      const tracked = hop.updatedContracts[id];
      if (tracked !== undefined && tracked.before !== expectedProfile.contract!.id)
        return refuse(`Profile ${id} hop prior contract digest differs from compiled execution manifest`);
    }
  } else if (digest(manifest) !== digest(expectedBase)) {
    return refuse('Execution manifest differs from compiled harness and installed catalog');
  }
  return copy(compiled);
}
