import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readOptionalWorkspaceBytes } from '@inventarch/db';
import { DISTRIBUTION_LIMITS } from '@inventarch/db/distribution';
import { createFile } from '@inventarch/distribution/services';
import type { PluginAsset, PluginFile, PluginResource } from '@inventarch/workspace-runtime/internal/generate';
import { ASSET_ROOT, HostPluginError } from '@inventarch/workspace-runtime/internal/host-plugin';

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

/**
 * The bytes of a workspace file plugin generation or its check reads, through db's workspace file reader within `limit`,
 * or undefined when nothing is at its name. A file that is there but is not a file of the workspace (a link or junction
 * on the way, a second name, anything but a regular file, or more than `limit` bytes) refuses IA-PLUGIN-INPUT before a
 * byte of it is used, so bytes from outside the workspace cannot reach a generated plugin or decide its check.
 */
export function workspaceFileBytes(root: string, path: string, limit: number): Buffer | undefined {
  let bytes: Uint8Array | undefined;
  try {
    bytes = readOptionalWorkspaceBytes(root, path, limit);
  } catch (error) {
    throw new HostPluginError(
      'IA-PLUGIN-INPUT',
      `${path} is not a file of this workspace (${(error as Error).message}); plugin generation reads only regular files inside the workspace, reached through no link or junction, of at most ${limit} bytes`,
    );
  }
  return bytes === undefined ? undefined : Buffer.from(bytes);
}
/** A metadata file plugin generation reads (`.ia/release.json`, `.ia/authoring.resources.json`, `.ia/bindings.json`, a kit's `bindings.json`), within the workspace metadata bound. */
export const pluginMetadataBytes = (root: string, path: string): Buffer | undefined =>
  workspaceFileBytes(root, path, DISTRIBUTION_LIMITS.metadata);
/** Exact UTF-8 text; bytes that are not throw, as JSON that does not parse does. */
export const exactUtf8 = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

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
  const manifest = readJson<{ files: ManifestFile[]; associations: Association[] }>(
    root,
    '.ia/authoring.resources.json',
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
  const release = readJson<{ assets: { path: string }[] }>(root, '.ia/release.json');
  const assets = release.assets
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
