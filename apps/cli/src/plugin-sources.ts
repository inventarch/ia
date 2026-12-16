import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DbError, readOptionalWorkspaceBytes } from '@inventarch/db';
import { DISTRIBUTION_LIMITS } from '@inventarch/db/distribution';
import { createFile } from '@inventarch/distribution/services';
import type { PluginAsset, PluginFile, PluginResource } from '@inventarch/workspace-runtime/internal/generate';
import { ASSET_ROOT, HostPluginError, type HostPluginCode } from '@inventarch/workspace-runtime/internal/host-plugin';

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
interface ManifestFile {
  path: string;
  bytes: number;
  sha256: string;
}
interface Association {
  owner: { identity: string };
  resources: { key: { path: string }; role: string; delivery: 'inline' | 'installed-reference' }[];
}

/** Whether `relative(base, path)` leaves `base`: `..` itself or a `..` segment first, never a name like `..x`. */
const leaves = (here: string): boolean => here === '..' || here.startsWith(`..${sep}`) || isAbsolute(here);

/** `path` with its longest existing prefix resolved through links, junctions and the volume's own spelling. */
export function canonical(path: string): string {
  let head = resolve(path);
  const rest: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    rest.unshift(basename(head));
    head = dirname(head);
  }
  try {
    head = realpathSync.native(head);
  } catch {
    // An unreadable prefix is compared as spelled.
  }
  return join(head, ...rest);
}

const contained = (base: string, path: string): string => {
  const resolved = resolve(base, path);
  const inside = relative(base, resolved);
  if (isAbsolute(path) || path.split(/[\\/]/).includes('..') || inside === '' || leaves(inside))
    throw new HostPluginError('IA-PLUGIN-PRODUCT', `${path} escapes the workspace`);
  return resolved;
};

/** The repair of a link or junction on the way, a second name or a file of another kind, ending with the refused command. */
export const replaceRepair = (rerun: string): string =>
  `Replace the entry the message names, or the link or junction on its way, with a regular file or folder inside the workspace (removing a file through a link removes the file it points to), then run ${rerun}.`;
/**
 * What repairs a refused file of the workspace: `replace` a link or junction on its way, a second name or a file of
 * another kind; `rename` a file whose name is not portable, with the entry that lists it; make it `readable` and within
 * its bound; `wait` until nothing writes it; `rewrite` it as UTF-8 JSON; or `repair` it as its message says.
 */
export type FileRepair = 'replace' | 'rename' | 'readable' | 'wait' | 'rewrite' | 'repair';
/** A file of the workspace plugin generation or its check refused, with the repair its cause needs. */
export class WorkspaceFileRefusal extends HostPluginError {
  constructor(
    code: HostPluginCode,
    message: string,
    readonly repair: FileRepair,
    /** The bytes the file is read within. */
    readonly limit: number,
  ) {
    super(code, message);
  }
}
/** A refused file's next action: the repair its cause needs, then `rerun`, the refused command, run again. */
export const refusedFileNext = (refusal: WorkspaceFileRefusal, rerun: string): string =>
  refusal.repair === 'rename'
    ? `Rename the file the message names to a portable name, and its entry in the descriptor or manifest that lists it, then run ${rerun}.`
    : refusal.repair === 'readable'
      ? `Make the file the message names, and the folders on its way, readable, and the file at most ${refusal.limit} bytes, then run ${rerun}.`
      : refusal.repair === 'wait'
        ? `Once nothing is writing the file the message names, run ${rerun}.`
        : refusal.repair === 'rewrite'
          ? `Write the file the message names again as UTF-8 JSON, then run ${rerun}.`
          : refusal.repair === 'repair'
            ? `Repair the file the message names, then run ${rerun}.`
            : replaceRepair(rerun);
/** db's reason for a workspace path its portable path rule refuses (D01a). */
const NONPORTABLE = 'IA-DB-PATH-UNSAFE: Nonportable workspace path: ';
/**
 * Why db's workspace file reader refused `path`, with the repair its cause needs: a link or junction on the way, a second
 * name or anything but a regular file is replaced; a name that is not portable is renamed with its entry; a file that
 * cannot be read or exceeds `limit` is made readable and small enough; one that changed while it was read is read again
 * once nothing writes it.
 */
function unreadInput(path: string, limit: number, error: unknown): WorkspaceFileRefusal {
  const reason = error instanceof Error ? error.message : String(error);
  const code = error instanceof DbError ? error.code : undefined;
  // A name db's portable path rule refuses (D01a) is refused before anything is opened: any file at it refuses again.
  if (code === 'IA-DB-PATH-UNSAFE' && reason.startsWith(NONPORTABLE))
    return new WorkspaceFileRefusal(
      'IA-PLUGIN-INPUT',
      `${path} is not a portable name (${reason}); rename it, and its entry in the descriptor or manifest that lists it, to a portable name`,
      'rename',
      limit,
    );
  if (code === 'IA-DB-PATH-UNSAFE')
    return new WorkspaceFileRefusal(
      'IA-PLUGIN-INPUT',
      `${path} is not a file of this workspace (${reason}); replace it, or the link or junction on its way, with a regular file or folder inside the workspace: plugin generation reads only regular files there, of at most ${limit} bytes`,
      'replace',
      limit,
    );
  if (code === 'IA-DB-SOURCE-UNAVAILABLE')
    return new WorkspaceFileRefusal(
      'IA-PLUGIN-INPUT',
      `${path} cannot be read (${reason}); make it a file you can read, of at most ${limit} bytes`,
      'readable',
      limit,
    );
  if (code === 'IA-DB-SOURCE-CHANGED')
    return new WorkspaceFileRefusal(
      'IA-PLUGIN-INPUT',
      `${path} changed while it was read (${reason}); run the command again once nothing is writing it`,
      'wait',
      limit,
    );
  return new WorkspaceFileRefusal(
    'IA-PLUGIN-INPUT',
    `${path} cannot be read as a file of this workspace (${reason})`,
    'repair',
    limit,
  );
}

/**
 * The bytes of a workspace file plugin generation or its check reads, through db's workspace file reader within `limit`,
 * or undefined when nothing is at its name. A file that is there but is not a file of the workspace (a link or junction
 * on the way, a second name, anything but a regular file, or more than `limit` bytes), or that cannot be read whole,
 * refuses IA-PLUGIN-INPUT with the repair its cause needs before a byte of it is used, so bytes from outside the
 * workspace cannot reach a generated plugin or decide its check.
 */
export function workspaceFileBytes(root: string, path: string, limit: number): Buffer | undefined {
  let bytes: Uint8Array | undefined;
  try {
    bytes = readOptionalWorkspaceBytes(root, path, limit);
  } catch (error) {
    throw unreadInput(path, limit, error);
  }
  return bytes === undefined ? undefined : Buffer.from(bytes);
}
/** A metadata file plugin generation reads (`.ia/release.json`, `.ia/authoring.resources.json`, `.ia/bindings.json`, a kit's `bindings.json`), within the workspace metadata bound. */
const pluginMetadataBytes = (root: string, path: string): Buffer | undefined =>
  workspaceFileBytes(root, path, DISTRIBUTION_LIMITS.metadata);
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** An authoring manifest of the shape `readPluginSources` reads: its files and associations, each row as it uses it. */
function manifestShaped(value: unknown): value is { files: ManifestFile[]; associations: Association[] } {
  if (!object(value) || !Array.isArray(value['files']) || !Array.isArray(value['associations'])) return false;
  const files = value['files'].every(
    (file) =>
      object(file) &&
      typeof file['path'] === 'string' &&
      typeof file['bytes'] === 'number' &&
      typeof file['sha256'] === 'string',
  );
  const associations = value['associations'].every(
    (association) =>
      object(association) &&
      object(association['owner']) &&
      typeof association['owner']['identity'] === 'string' &&
      Array.isArray(association['resources']) &&
      association['resources'].every(
        (use) =>
          object(use) &&
          object(use['key']) &&
          typeof use['key']['path'] === 'string' &&
          typeof use['role'] === 'string' &&
          (use['delivery'] === 'inline' || use['delivery'] === 'installed-reference'),
      ),
  );
  return files && associations;
}
/** Exact UTF-8 text; bytes that are not throw, as JSON that does not parse does. */
const exactUtf8 = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
/**
 * The text of optional metadata plugin generation reads (`.ia/bindings.json`, `.ia/release.json`, a kit's
 * `bindings.json`), or undefined when it is absent. Bytes that are not exact UTF-8 refuse IA-PLUGIN-PRODUCT, as an
 * authoring manifest or release descriptor that is not refuses: no byte is replaced, and the file is never taken for
 * absent. Text that is not JSON is the caller's, which keeps its fallback.
 */
export function optionalMetadataText(root: string, path: string): string | undefined {
  const bytes = pluginMetadataBytes(root, path);
  if (bytes === undefined) return undefined;
  try {
    return exactUtf8(bytes);
  } catch (error) {
    throw new WorkspaceFileRefusal(
      'IA-PLUGIN-PRODUCT',
      `${path} is not exact UTF-8 (${(error as Error).message}); write it again as UTF-8 JSON`,
      'rewrite',
      DISTRIBUTION_LIMITS.metadata,
    );
  }
}

const readJson = <T>(root: string, path: string): T => {
  const bytes = pluginMetadataBytes(root, path);
  try {
    if (bytes === undefined) throw new Error('no such file');
    return JSON.parse(exactUtf8(bytes)) as T;
  } catch (error) {
    throw new HostPluginError(
      'IA-PLUGIN-PRODUCT',
      `${path} is missing or not valid JSON (${(error as Error).message}); lower the plugin again`,
    );
  }
};

/**
 * A resource or asset's bytes, read as a file of the workspace within the distribution's file bound: a path that escapes
 * the workspace is refused (IA-PLUGIN-PRODUCT), as is a missing file, and a link or junction on the way, a second name or
 * anything but a regular file is refused (IA-PLUGIN-INPUT), so projection never reads, pins or copies bytes from outside
 * the root.
 */
const readContained = (root: string, path: string): Buffer => {
  contained(root, path);
  const bytes = workspaceFileBytes(root, path, DISTRIBUTION_LIMITS.file);
  if (bytes === undefined)
    throw new HostPluginError('IA-PLUGIN-PRODUCT', `${path} cannot be read; lower the plugin again`);
  return bytes;
};

/** The resources a lowered workspace's authoring manifest binds, each verified against its pin, and its plugin assets. */
export function readPluginSources(root: string): { resources: PluginResource[]; assets: PluginAsset[] } {
  const manifest = readJson<unknown>(root, '.ia/authoring.resources.json');
  // Metadata of another shape is a product to lower again, never an internal failure.
  if (!manifestShaped(manifest))
    throw new HostPluginError(
      'IA-PLUGIN-PRODUCT',
      '.ia/authoring.resources.json is not an authoring manifest: files, each with a path, a size and a sha256, and associations, each with an owner and its resources; lower the plugin again',
    );
  const bytesOf = new Map<string, Buffer>();
  for (const file of manifest.files) {
    const bytes = readContained(root, file.path);
    if (bytes.length !== file.bytes || sha(bytes) !== file.sha256)
      throw new HostPluginError(
        'IA-RESOURCE-DIGEST',
        `${file.path} differs from its pinned sha256; nothing was written`,
      );
    bytesOf.set(file.path, bytes);
  }
  const plugin = /^\.ia\/src\/systems\/[a-z][a-z0-9-]*\/plugin\//;
  const resources = manifest.associations.flatMap((association) =>
    association.resources.map((use) => {
      const bytes = bytesOf.get(use.key.path);
      if (bytes === undefined)
        throw new HostPluginError(
          'IA-PLUGIN-PRODUCT',
          `${use.key.path} is bound to ${association.owner.identity} but not pinned in the manifest`,
        );
      return {
        owner: association.owner.identity,
        role: use.role,
        delivery: use.delivery,
        output: use.key.path.replace(plugin, ''),
        bytes,
      };
    }),
  );
  const release = readJson<unknown>(root, '.ia/release.json');
  if (
    !object(release) ||
    !Array.isArray(release['assets']) ||
    !release['assets'].every((asset) => object(asset) && typeof asset['path'] === 'string')
  )
    throw new HostPluginError(
      'IA-PLUGIN-PRODUCT',
      '.ia/release.json is not a release descriptor with an assets list of paths; lower the plugin again',
    );
  const assets = (release['assets'] as { path: string }[])
    .filter((asset) => asset.path.startsWith(`${ASSET_ROOT}/`))
    .map((asset) => ({ output: asset.path.slice(ASSET_ROOT.length + 1), bytes: readContained(root, asset.path) }));
  return { resources, assets };
}

/**
 * Refuses an `--out` that is a file, is not empty, or lies in, equals or contains the workspace; returns it resolved.
 * Run for the plan as well as the apply, so a plan never promises what the apply refuses.
 */
export function checkPluginOut(root: string, out: string): string {
  const resolved = resolve(out);
  // Judged on the volume's own paths, so an --out reached through a link or junction into the workspace is inside it.
  const [here, base] = [canonical(resolved), canonical(root)];
  const inside = !leaves(relative(base, here));
  const contains = !leaves(relative(here, base));
  if (inside || contains)
    throw new HostPluginError(
      'IA-PLUGIN-OUT',
      `${resolved} is the workspace, inside it or above it; choose a directory outside ${resolve(root)}${sep}`,
    );
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory())
      throw new HostPluginError('IA-PLUGIN-OUT', `${resolved} is a file; --out takes an absent or empty directory`);
    if (readdirSync(resolved).length > 0)
      throw new HostPluginError('IA-PLUGIN-OUT', `${resolved} is not empty; --out takes an absent or empty directory`);
  }
  return resolved;
}

/** Writes every file create-only into `out`, which must be absent or empty; a refusal writes nothing. */
export function writeFreshPlugin(out: string, files: readonly PluginFile[]): void {
  if (existsSync(out)) {
    if (!statSync(out).isDirectory())
      throw new HostPluginError('IA-PLUGIN-OUT', `${out} is a file; --out takes an absent or empty directory`);
    if (readdirSync(out).length > 0)
      throw new HostPluginError('IA-PLUGIN-OUT', `${out} is not empty; --out takes an absent or empty directory`);
  }
  mkdirSync(out, { recursive: true });
  for (const file of files) createFile(out, file.path, file.bytes, 0o644);
}
