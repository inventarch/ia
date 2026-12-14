/** Ending a started program with everything it started, shared by a batch's commands and npm's. */
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { windowsSystemProgram } from './program.js';
import type { Env } from './program.js';

/**
 * Whether a child gets a process group of its own. Node's `detached` makes it a session as well, with no controlling
 * terminal: nothing in it can stop on the terminal or take the terminal's Ctrl-C, and opening `/dev/tty` fails, so
 * whatever would ask there (ssh, git, a hook, a signing key's passphrase) fails at once instead of holding the command.
 * Windows has no such groups, and keeps `stopTree`'s taskkill.
 */
export const OWN_GROUP = process.platform !== 'win32';
/** Sends `signal` to the child's whole group; one already gone is not an error. */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Every process of the group has ended.
  }
}
/**
 * Ends `child` and every process it started that stayed in its group (on Windows, in its tree: a `.cmd` runs its
 * program as cmd.exe's child), so a grandchild (an install's own scripts) cannot go on writing into the child's folder
 * while later steps run there, or as it is removed. A process that made a session of its own has left the tree, and stays.
 */
export function stopTree(child: ChildProcess, env: Env): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    const taskkill = windowsSystemProgram(env, 'taskkill.exe');
    if (existsSync(taskkill))
      spawnSync(taskkill, ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
  }
  if (OWN_GROUP) signalGroup(child, 'SIGKILL');
  child.kill('SIGKILL');
}
