import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';

// The task pin lock's rule (`.binding.lock` in pin.ts), its loop copied: the same wait and poll, and no takeover.
/** How long a writer waits for another holder of a folder lock before it refuses; a holder keeps it for milliseconds. */
export const LOCK_WAIT_MS = 5000;
/** How often a waiting writer tries the lock again. */
const LOCK_POLL_MS = 50;

/**
 * Takes the lock `lock`, a folder made exclusively, and returns what the volume reports for the folder made, so the
 * holder removes that folder and no other when it is done. While another holder has it, the make is tried again every
 * `LOCK_POLL_MS` for up to `LOCK_WAIT_MS`, then `busy()` is thrown; any other failure to make the folder is thrown as
 * it is. A held lock is never taken over, however old: a holder that stopped while it held one leaves it until a person
 * removes it. The session writer takes the sessions folder's `.lock` this way.
 */
export function takeFolderLock(lock: string, busy: () => Error): BigIntStats {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw busy();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
      continue;
    }
    try {
      return lstatSync(lock, { bigint: true });
    } catch (error) {
      // Just made, so no other holder has it yet: let it go rather than leave a lock no one can name as theirs.
      rmSync(lock, { recursive: true, force: true });
      throw error;
    }
  }
}
