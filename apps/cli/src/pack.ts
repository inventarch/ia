/**
 * `ia pack`: docs/specs/consumer-cli-contract/README.md §2.7.
 *
 * The consumer form renames the native `--source-root` to the common `--root` and defaults the output directory
 * the native form requires. The packer itself is unchanged, including its recheck that the descriptor did not
 * change while the archive was being built, which is the only reason `IA-DIST-SOURCE-CHANGED` can appear here.
 *
 * The digests are the integrity output: they are what a consumer checks an acquired artifact against. The archive
 * name is its own digest, so re-packing unchanged sources on the same zlib build targets a path that already exists — refused by
 * default with a next action naming --force.
 *
 * A release descriptor may name no `@distribution`: a default `ia init` authors none, because an application
 * repository releases nothing. Such a descriptor has nothing to pack, so it is refused before the packer reads anything
 * else, naming the word's schema.
 *
 * The minimum `inventarch/language` base the records need is checked before anything is written (`requireFloor` in
 * floor.ts): records no base reads, or a declared range admitting a base below the minimum, refuse with
 * `IA-CLI-CONFLICT`; a range higher than needed packs and reports the minimum (`floor` in the JSON, a warning in the
 * report). A release that ships its own version of a word that the base ships too packs and reports the word
 * (`redeclared` in the JSON, a warning for each).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { decodeReleaseDescriptor, DISTRIBUTION_LIMITS } from '@inventarch/db/distribution';
import type { ReleaseDescriptor } from '@inventarch/db/distribution';
import { packToDirectory, readWorkspaceFile, readWorkspaceJson, replace } from '@inventarch/distribution/services';
import type { PackedArchive } from '@inventarch/distribution/services';
import type { Context, Result } from './consumer.js';
import { Refusal, requireRoot, respell } from './consumer.js';
import { redeclaredRows, requireFloor } from './floor.js';
import type { Redeclared } from './floor.js';
import { codeOf, openRefusal } from './session.js';
import type { Capabilities } from './render.js';
import { atom, document, entry, fieldRows, headerLine, quote, sectionLabel, truncateDigest, words } from './render.js';

export const DEFAULT_OUT = '.ia/work/dist';
/** The rendered form lists the first 20 members and names the rest rather than printing them. */
export const LISTED_MEMBERS = 20;

export interface PackView {
  readonly root: string;
  readonly out: string;
  readonly packed: PackedArchive;
  /**
   * The minimum `inventarch/language` base the packed records need, present only when the declared range is higher
   * than that (floor.ts `requireFloor`); a range below it refuses before packing.
   */
  readonly floor?: { readonly minimum: string; readonly declared: string };
  readonly redeclared?: readonly Redeclared[];
}

export const expandedBytes = (packed: PackedArchive): number =>
  packed.manifest.files.reduce((total, file) => total + file.bytes, 0);

export function packEnvelope(view: PackView): unknown {
  return {
    version: 1,
    ...view.packed,
    ...(view.floor === undefined ? {} : { floor: view.floor.minimum }),
    ...(view.redeclared?.length ? { redeclared: view.redeclared } : {}),
  };
}

export function renderPack(view: PackView, caps: Capabilities): string {
  const { packed } = view,
    members = packed.manifest.files.map((file) => file.path);
  return document(
    [
      headerLine('Pack', `${packed.manifest.id} ${packed.manifest.version}`, [{ text: view.out, column: 50 }], caps),
      entry(
        [
          words(
            `${members.length} ${members.length === 1 ? 'file' : 'files'}, ${expandedBytes(packed)} bytes expanded.`,
          ),
        ],
        { depth: 1, symbol: 'success' },
        caps,
      ),
      [
        sectionLabel('Integrity', caps),
        ...fieldRows(
          [
            { label: 'Archive', value: [atom(`sha256 ${truncateDigest(packed.archive, caps.ascii)}`, null, 0)] },
            {
              label: 'Manifest',
              value: [atom(`sha256 ${truncateDigest(packed.manifestDigest, caps.ascii)}`, null, 0)],
            },
            {
              label: 'Source',
              value: [atom(`sha256 ${truncateDigest(packed.sourceFingerprint, caps.ascii)}`, null, 0)],
            },
            // The file name carries the archive digest whole: a digest inside an identifier is never truncated.
            { label: 'File', value: [atom(packed.path, 'cyan', 0)] },
          ],
          { depth: 1 },
          caps,
        ),
      ],
      [
        sectionLabel('Members', caps),
        ...members
          .slice(0, LISTED_MEMBERS)
          .flatMap((path) => entry([[atom(path, 'cyan', 0)]], { depth: 1, symbol: 'info' }, caps)),
        ...(members.length > LISTED_MEMBERS
          ? entry(
              [words(`${caps.ascii ? '...' : '…'} and ${members.length - LISTED_MEMBERS} more`, 'dim')],
              { depth: 1 },
              caps,
            )
          : []),
      ],
      view.floor === undefined
        ? []
        : entry(
            [
              words(
                `The declared range ${view.floor.declared} is higher than these records need: ^${view.floor.minimum} is enough.`,
              ),
            ],
            { depth: 0, symbol: 'warning' },
            caps,
          ),
      redeclaredRows(view.redeclared ?? [], 'pack', caps),
      entry(
        [
          words(
            'Verify an acquired copy against the archive digest above before installing it: the file name is that digest.',
          ),
        ],
        { depth: 0, symbol: 'step' },
        caps,
      ),
    ],
    { leadingBlank: true },
  );
}

/** The default directory is created by this command; a supplied one that is absent is a refusal. */
const destination = (root: string, cwd: string, supplied: string | undefined): string => {
  if (supplied === undefined) {
    const path = resolve(root, DEFAULT_OUT);
    mkdirSync(path, { recursive: true });
    return path;
  }
  return isAbsolute(supplied) ? resolve(supplied) : resolve(cwd, supplied);
};

export function collectPack(
  root: string,
  cwd: string,
  descriptorPath: string,
  out: string | undefined,
  force: boolean,
  /** The command that overwrites, named by the existing-archive refusal; by default this pack in this root again. */
  overwrite: string = forced(descriptorPath, out, root),
): PackView {
  // outputRoot is a thunk: a pack that refuses never selects or creates a destination for an archive that does
  // not exist. With --force the archive lands in a private directory first, because the packer's own publish
  // step refuses an existing entry and carries no bytes back for a second attempt.
  let selected: string | undefined;
  const select = (): string => {
    selected ??= destination(root, cwd, out);
    return selected;
  };
  if (!force) {
    const packed = attempt(() => packToDirectory({ sourceRoot: root, descriptorPath, outputRoot: select }), overwrite);
    return { root, out: select(), packed };
  }
  let staging: string | undefined;
  const stage = (): string => {
    staging = mkdtempSync(resolve(select(), '.pack-'));
    return staging;
  };
  try {
    const packed = attempt(() => packToDirectory({ sourceRoot: root, descriptorPath, outputRoot: stage }), overwrite);
    const content = readWorkspaceFile({ root: staging!, path: packed.path, limit: DISTRIBUTION_LIMITS.compressed });
    replace(select(), packed.path, content);
    return { root, out: select(), packed };
  } finally {
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * A release descriptor, as db decodes it, that names no `distribution` has nothing to release. A file that cannot be
 * read or is no release descriptor is left to the packer, whose own refusal names it, so only this one case is the
 * CLI's to classify. Decoding is pure, so the refusal still comes before the packer reads anything else. The decoded
 * descriptor is returned for the minimum-base check; undefined when it is the packer's to refuse.
 */
function requireDistribution(root: string, descriptor: string): ReleaseDescriptor | undefined {
  let decoded: ReleaseDescriptor;
  try {
    decoded = decodeReleaseDescriptor(readWorkspaceJson({ root, path: descriptor }));
  } catch {
    return undefined;
  }
  if (decoded.distribution !== undefined) return decoded;
  throw new Refusal(
    'IA-CLI-CONFLICT',
    `The release descriptor ${descriptor} names no distribution, so this workspace has nothing to pack`,
    3,
    { path: descriptor },
    'Run "ia vocabulary distribution" for the record a release needs: a @distribution in a system folder whose identity the descriptor names as distribution.',
  );
}

/** The existing-archive refusal is the service's own code; only the next action naming --force is the CLI's. */
function attempt(run: () => PackedArchive, overwrite: string): PackedArchive {
  try {
    return run();
  } catch (error) {
    if (codeOf(error, '') !== 'IA-DIST-LOCAL-MODIFICATION') throw error;
    throw new Refusal(
      'IA-DIST-LOCAL-MODIFICATION',
      'An archive with this content digest is already in the output directory',
      3,
      null,
      `Run "${overwrite}" to overwrite it.`,
    );
  }
}

/** The refused pack again with `--force`, so the one flag the remedy needs is named in a runnable command. */
function forced(descriptor: string, out: string | undefined, root: string | undefined): string {
  return [
    'ia pack --descriptor',
    quote(descriptor),
    ...(out === undefined ? [] : ['--out', quote(out)]),
    '--force',
    ...(root === undefined ? [] : ['--root', quote(root)]),
  ].join(' ');
}

export function runPack(context: Context): Result {
  const { args, caps, json } = context;
  const root = requireRoot(context),
    descriptor = args.value('descriptor')!;
  const decoded = requireDistribution(root, descriptor);
  // The minimum language base the records need, checked against the declared range before anything is written.
  const measured = decoded === undefined ? undefined : requireFloor(context, root, descriptor, decoded);
  let view: PackView;
  try {
    view = collectPack(
      root,
      context.host.cwd,
      descriptor,
      args.value('out'),
      args.flag('force'),
      forced(descriptor, args.value('out'), args.value('root')),
    );
  } catch (error) {
    // A missing or drifted installation names `ia restore --apply --yes` (matching `ia validate`), and a descriptor
    // that is not there names the pack with the one value to correct; the code and message are the service's (§4).
    const code = codeOf(error, '');
    if (code === 'IA-DB-SOURCE-UNAVAILABLE') throw openRefusal(error, root);
    const message = error instanceof Error ? error.message : String(error);
    if (code !== 'IA-DIST-INPUT-INVALID' || !message.endsWith(`Missing input ${descriptor}`)) throw error;
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      message,
      3,
      null,
      `Run "${respell(context, { options: { descriptor: ['<file>'] } })}" naming an existing descriptor.`,
    );
  }
  view = { ...view, ...measured };
  // Packing has no "ran correctly, bad result" state, so this verb never returns 1.
  return json
    ? { exitCode: 0, stdout: JSON.stringify(packEnvelope(view)) + '\n', stderr: '' }
    : { exitCode: 0, stdout: renderPack(view, caps), stderr: '' };
}
