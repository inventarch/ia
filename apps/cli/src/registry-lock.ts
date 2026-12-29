/**
 * The MCP door workspace registry's store lock (`<IA home>/workspace-locations.json.lock`). Every mutation reads,
 * checks and replaces `workspace-locations.json` as one transaction so two `ia` processes cannot lose an update.
 *
 * Mirrors `tracked-lock.ts`: owner-stamped lock via `@inventarch/distribution/home-lock` that never steals another
 * owner's lock, refusing as `IA-CLI-REGISTRY-LOCKED` or `IA-CLI-REGISTRY-LOCK-LEFT` and honouring `AbortSignal`.
 */
import { HomeLockedError, HomeLockLeftError, withHomeLock } from '@inventarch/distribution/home-lock';
import type { HomeLockOptions } from '@inventarch/distribution/home-lock';
import { REGISTRY_LOCK_FILE } from '@inventarch/runtime/method';
import { Refusal } from './consumer.js';

export { REGISTRY_LOCK_FILE };

export type RegistryLockOptions = HomeLockOptions;

/**
 * Runs `action` holding `<IA home>/workspace-locations.json.lock`. Refuses as `IA-CLI-REGISTRY-LOCKED` when another
 * holder stays past `waitMs` (never stealing another owner's lock) and `IA-CLI-REGISTRY-LOCK-LEFT` when this call's
 * own lock could not be removed after writing.
 */
export async function withRegistryLock<T>(
  home: string,
  action: () => T,
  options: RegistryLockOptions = {},
): Promise<T> {
  try {
    return await withHomeLock(home, REGISTRY_LOCK_FILE, action, options);
  } catch (error) {
    if (error instanceof HomeLockLeftError)
      throw new Refusal(
        'IA-CLI-REGISTRY-LOCK-LEFT',
        `The change was made, but its lock could not be removed: ${error.message}`,
        3,
        { path: error.lock },
        `Once no other ia process is running on this host, delete ${error.lock} by hand (until then every change to the door workspace registry waits for it and refuses), then run "ia workspaces registered" to see the change.`,
      );
    if (!(error instanceof HomeLockedError)) throw error;
    throw new Refusal(
      'IA-CLI-REGISTRY-LOCKED',
      `The door workspace registry is locked by another ia process (${error.held}): ${error.lock}`,
      3,
      { path: error.lock },
      `Wait for the other "ia workspaces" command to finish. ia never removes another owner's lock automatically: if no ia process is running on ${error.host}, delete ${error.lock} by hand, then run the command again.`,
    );
  }
}
