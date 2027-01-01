/**
 * `ia workspaces registered | register | unregister` (`inventarch/ia#446`).
 *
 * Verifies strict separation between `tracked-workspaces.json` (`list|add|find|remove`) and the MCP door
 * trust registry `workspace-locations.json` (`registered|register|unregister`), interactive confirmation,
 * `--yes` / `--json` semantics, physical identity matching, lock contention, and unsafe path refusals.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { inertCommandRoot } from '@inventarch/runtime';
import { REGISTRY_FILE } from '@inventarch/runtime/method';
import { REGISTRY_LOCK_FILE } from '../src/registry-lock.js';
import { TRACKED_FILE } from '../src/tracked.js';
import { cleanup, quoteCommandRoot, run, scratch } from './workspace-fixture.js';

afterAll(cleanup);

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const home = (): { readonly home: string; readonly env: { readonly IA_HOME: string } } => {
  const at = resolve(scratch('workspaces-reg-home'), '.ia');
  return { home: at, env: { IA_HOME: at } };
};
function workspaceAt(root: string, name?: string): string {
  mkdirSync(resolve(root, '.ia/src'), { recursive: true });
  if (name !== undefined) writeFileSync(resolve(root, '.ia/src/workspace.ia'), `@workspace ${name}\n`);
  return root;
}
const registeredRows = (
  at: string,
): readonly { readonly id: string; readonly root: string; readonly label?: string }[] =>
  existsSync(resolve(at, REGISTRY_FILE))
    ? (JSON.parse(readFileSync(resolve(at, REGISTRY_FILE), 'utf8')) as { workspaces: [] }).workspaces
    : [];

it('registered on an empty home prints the hint and --json returns empty list', async () => {
  const { env } = home();
  const human = await run(['workspaces', 'registered'], { env });
  expect(human.exitCode, human.stderr).toBe(0);
  expect(flat(human.stdout)).toContain('No workspaces registered with the MCP door.');
  expect(flat(human.stdout)).toContain('ia workspaces register <directory>');

  const machine = await run(['workspaces', 'registered', '--json'], { env });
  expect(machine.exitCode, machine.stderr).toBe(0);
  expect(JSON.parse(machine.stdout)).toEqual({ version: 1, workspaces: [] });
});

it('requires --yes without a terminal or under --json, and confirms interactively before writing', async () => {
  const { home: at, env } = home();
  const root = workspaceAt(resolve(scratch('workspaces-reg'), 'repo'), 'demo');

  // Non-interactive without --yes -> exit 2 usage error, writes nothing.
  const noYes = await run(['workspaces', 'register', root], { env });
  expect(noYes.exitCode).toBe(2);
  expect(flat(noYes.stderr)).toContain('requires --yes');
  expect(existsSync(resolve(at, REGISTRY_FILE))).toBe(false);

  // --json without --yes -> exit 2 usage error even when interactive.
  const jsonNoYes = await run(['workspaces', 'register', root, '--json'], { env, interactive: true, answers: ['y'] });
  expect(jsonNoYes.exitCode).toBe(2);
  expect(flat(jsonNoYes.stdout + jsonNoYes.stderr)).toContain('requires --yes');
  expect(existsSync(resolve(at, REGISTRY_FILE))).toBe(false);

  // Interactive declined -> exit 0, writes nothing.
  const prompts: string[] = [];
  const declined = await run(['workspaces', 'register', root], {
    env,
    interactive: true,
    answers: ['n'],
    prompts,
  });
  expect(declined.exitCode, declined.stderr).toBe(0);
  expect(prompts.join('')).toContain(realpathSync.native(root));
  expect(prompts.join('')).toContain('workspace-locations.json');
  expect(flat(declined.stdout)).toContain('Registration cancelled');
  expect(existsSync(resolve(at, REGISTRY_FILE))).toBe(false);

  // Interactive accepted -> writes workspace-locations.json only.
  const accepted = await run(['workspaces', 'register', root], {
    env,
    interactive: true,
    answers: ['y'],
  });
  expect(accepted.exitCode, accepted.stderr).toBe(0);
  expect(flat(accepted.stdout)).toContain('Registered demo with the MCP door');
  expect(registeredRows(at)).toHaveLength(1);
  expect(existsSync(resolve(at, TRACKED_FILE))).toBe(false);
});

it('register --yes --json, registered, and unregister keep tracked-workspaces.json and workspace-locations.json strictly separate', async () => {
  const { home: at, env } = home();
  const rootA = workspaceAt(resolve(scratch('workspaces-reg'), 'alpha'), 'alpha');
  const rootB = workspaceAt(resolve(scratch('workspaces-reg'), 'beta'), 'beta');

  // 1. `ia workspaces add` touches ONLY tracked-workspaces.json (never workspace-locations.json).
  expect((await run(['workspaces', 'add', rootA, '--json'], { env })).exitCode).toBe(0);
  expect(existsSync(resolve(at, TRACKED_FILE))).toBe(true);
  expect(existsSync(resolve(at, REGISTRY_FILE))).toBe(false);

  // 2. `ia workspaces register` touches ONLY workspace-locations.json (never tracked-workspaces.json).
  const trackedBefore = readFileSync(resolve(at, TRACKED_FILE), 'utf8');
  const registered = await run(['workspaces', 'register', rootB, '--label', 'Beta Repo', '--yes', '--json'], { env });
  expect(registered.exitCode, registered.stdout + registered.stderr).toBe(0);
  expect(JSON.parse(registered.stdout)).toEqual({
    version: 1,
    status: 'registered',
    registered: true,
    workspace: {
      id: 'beta',
      root: realpathSync.native(rootB),
      label: 'Beta Repo',
      added: expect.any(String),
      state: 'present',
    },
  });
  expect(readFileSync(resolve(at, TRACKED_FILE), 'utf8')).toBe(trackedBefore);

  // Idempotent re-register of same workspace returns status: 'already'.
  const again = await run(['workspaces', 'register', rootB, '--yes', '--json'], { env });
  expect(again.exitCode, again.stdout).toBe(0);
  expect(JSON.parse(again.stdout)).toMatchObject({ status: 'already', registered: true });

  // `registered` lists only workspace-locations.json.
  const listed = JSON.parse((await run(['workspaces', 'registered', '--json'], { env })).stdout) as {
    workspaces: { id: string; root: string }[];
  };
  expect(listed.workspaces.map((row) => row.id)).toEqual(['beta']);

  // `ia workspaces remove` removes from tracked-workspaces.json without touching workspace-locations.json.
  const regBeforeRemove = readFileSync(resolve(at, REGISTRY_FILE), 'utf8');
  expect((await run(['workspaces', 'remove', 'alpha', '--json'], { env })).exitCode).toBe(0);
  expect(readFileSync(resolve(at, REGISTRY_FILE), 'utf8')).toBe(regBeforeRemove);

  // `ia workspaces unregister` matches via symlink/junction physical identity and touches ONLY workspace-locations.json.
  const linkB = resolve(scratch('workspaces-reg'), 'beta-link');
  symlinkSync(rootB, linkB, 'junction');
  const trackedBeforeUnreg = readFileSync(resolve(at, TRACKED_FILE), 'utf8');
  const unregistered = await run(['workspaces', 'unregister', linkB, '--yes', '--json'], { env });
  expect(unregistered.exitCode, unregistered.stdout + unregistered.stderr).toBe(0);
  expect(JSON.parse(unregistered.stdout)).toEqual({
    version: 1,
    removed: {
      id: 'beta',
      root: realpathSync.native(rootB),
      label: 'Beta Repo',
      added: expect.any(String),
    },
    unregistered: true,
  });
  expect(registeredRows(at)).toEqual([]);
  expect(existsSync(rootB)).toBe(true);
  expect(readFileSync(resolve(at, TRACKED_FILE), 'utf8')).toBe(trackedBeforeUnreg);
});

it('refuses roots inside IA_HOME, dangling links, non-workspaces, duplicate ids, unknown unregisters, and held locks', async () => {
  const { home: at, env } = home();
  const insideHome = workspaceAt(resolve(at, 'nested-ws'), 'nested');
  const resInside = await run(['workspaces', 'register', insideHome, '--yes', '--json'], { env });
  expect(resInside.exitCode).toBe(3);
  expect(JSON.parse(resInside.stdout).code).toBe('IA-DIST-PATH-UNSAFE');

  const plainDir = scratch('workspaces-reg-plain');
  const resPlain = await run(['workspaces', 'register', plainDir, '--yes', '--json'], { env });
  expect(resPlain.exitCode).toBe(3);
  expect(JSON.parse(resPlain.stdout).code).toBe('IA-DB-ROOT-INVALID');

  const danglingLink = resolve(scratch('workspaces-reg-dangling'), 'broken-link');
  symlinkSync(resolve(plainDir, 'does-not-exist'), danglingLink, 'junction');
  const resDangling = await run(['workspaces', 'register', danglingLink, '--yes', '--json'], { env });
  expect(resDangling.exitCode).toBe(3);
  expect(JSON.parse(resDangling.stdout).code).toBe('IA-CORE-USAGE');

  const repo1 = workspaceAt(resolve(scratch('workspaces-reg-dup'), 'one'), 'same');
  const repo2 = workspaceAt(resolve(scratch('workspaces-reg-dup'), 'two'), 'same');
  expect((await run(['workspaces', 'register', repo1, '--yes', '--json'], { env })).exitCode).toBe(0);

  // Same root with different id -> IA-CLI-REGISTRY-EXISTS.
  const sameRootNewId = await run(['workspaces', 'register', repo1, '--id', 'renamed', '--yes', '--json'], { env });
  expect(sameRootNewId.exitCode).toBe(3);
  expect(JSON.parse(sameRootNewId.stdout).code).toBe('IA-CLI-REGISTRY-EXISTS');

  // Different root with same id -> IA-CLI-REGISTRY-ID.
  const diffRootSameId = await run(['workspaces', 'register', repo2, '--yes', '--json'], { env });
  expect(diffRootSameId.exitCode).toBe(3);
  expect(JSON.parse(diffRootSameId.stdout).code).toBe('IA-CLI-REGISTRY-ID');

  // Unknown unregister target -> IA-CORE-REGISTRY-UNKNOWN.
  const unknown = await run(['workspaces', 'unregister', 'nope', '--yes', '--json'], { env });
  expect(unknown.exitCode).toBe(3);
  expect(JSON.parse(unknown.stdout).code).toBe('IA-CORE-REGISTRY-UNKNOWN');

  // Unregistering a deleted directory works by id.
  rmSync(repo1, { recursive: true, force: true });
  const removedGone = await run(['workspaces', 'unregister', 'same', '--yes', '--json'], { env });
  expect(removedGone.exitCode).toBe(0);
  expect(registeredRows(at)).toEqual([]);

  // Held registry lock refuses with IA-CLI-REGISTRY-LOCKED and leaves lock untouched.
  const lockPath = resolve(at, REGISTRY_LOCK_FILE);
  mkdirSync(at, { recursive: true });
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, host: 'other-host', started: '2026-12-29T00:00:00.000Z' }));
  const locked = await run(['workspaces', 'register', repo2, '--yes', '--json'], { env });
  expect(locked.exitCode).toBe(3);
  expect(JSON.parse(locked.stdout).code).toBe('IA-CLI-REGISTRY-LOCKED');
  expect(existsSync(lockPath)).toBe(true);
}, 30_000);

it('unregister <dir> removes all duplicate format-1 rows, unregister <id> warns on remaining rows, and registered flags symlink-replaced format-2 folders', async () => {
  const { home: at, env } = home();
  const folder = workspaceAt(resolve(scratch('workspaces-reg-legacy'), 'shared'), 'shared');
  const other = workspaceAt(resolve(scratch('workspaces-reg-legacy'), 'other'), 'other');
  mkdirSync(at, { recursive: true });

  // Format-1 registry with two ids pointing to the same folder.
  writeFileSync(
    resolve(at, REGISTRY_FILE),
    JSON.stringify({
      format: 1,
      locations: {
        one: { path: folder },
        two: { path: folder },
      },
    }),
  );
  // Unregistering by directory removes BOTH rows so the door no longer trusts the folder.
  const byDir = await run(['workspaces', 'unregister', folder, '--yes', '--json'], { env });
  expect(byDir.exitCode, byDir.stdout + byDir.stderr).toBe(0);
  expect(JSON.parse(byDir.stdout)).toMatchObject({
    unregistered: true,
    removed: { id: 'one' },
    removedAll: [{ id: 'one' }, { id: 'two' }],
  });
  expect(registeredRows(at)).toEqual([]);

  // Unregistering by id warns when another id still admits the same folder.
  writeFileSync(
    resolve(at, REGISTRY_FILE),
    JSON.stringify({
      format: 1,
      locations: {
        one: { path: folder },
        two: { path: folder },
      },
    }),
  );
  const byId = await run(['workspaces', 'unregister', 'one', '--yes'], { env });
  expect(byId.exitCode, byId.stderr).toBe(0);
  expect(flat(byId.stdout)).toContain('still admitted to the MCP door under two');
  expect(registeredRows(at).map((r) => r.id)).toEqual(['two']);

  // Format-2 row whose folder was replaced by a symlink pointing to another workspace is NOT reported as `present`.
  const { env: env2 } = home();
  expect((await run(['workspaces', 'register', folder, '--yes', '--json'], { env: env2 })).exitCode).toBe(0);
  rmSync(folder, { recursive: true, force: true });
  symlinkSync(other, folder, 'junction');
  const listed = await run(['workspaces', 'registered', '--json'], { env: env2 });
  expect(listed.exitCode, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout).workspaces[0]?.state).toBe('unreadable');

  // Legacy format-1 registry with a symlink row: registering another workspace canonicalizes the existing row to its
  // real path so it remains `present` (not `unreadable`), and re-registering a symlink-stored format-2 row repairs it.
  const { home: at3, env: env3 } = home();
  mkdirSync(at3, { recursive: true });
  const realWs = realpathSync.native(workspaceAt(resolve(scratch('legacy-upgrade'), 'real legacy ws')));
  const linkWs = resolve(scratch('legacy-link-holder'), 'linked-ws');
  mkdirSync(resolve(linkWs, '..'), { recursive: true });
  symlinkSync(realWs, linkWs, 'junction');
  const secondWs = realpathSync.native(workspaceAt(resolve(scratch('legacy-upgrade-2'), 'second-new-ws')));
  writeFileSync(
    resolve(at3, REGISTRY_FILE),
    JSON.stringify({
      format: 1,
      locations: { legacy: { path: linkWs } },
    }),
  );
  const addSecond = await run(['workspaces', 'register', secondWs, '--yes', '--json'], { env: env3 });
  expect(addSecond.exitCode, addSecond.stderr).toBe(0);
  const afterUpgrade = await run(['workspaces', 'registered', '--json'], { env: env3 });
  expect(afterUpgrade.exitCode, afterUpgrade.stderr).toBe(0);
  const upgradedRows = JSON.parse(afterUpgrade.stdout).workspaces as { id: string; root: string; state: string }[];
  expect(upgradedRows.find((r) => r.id === 'legacy')).toMatchObject({ root: realWs, state: 'present' });

  // Format-2 row manually holding a symlink root is repaired to the real path by re-registering that folder.
  writeFileSync(
    resolve(at3, REGISTRY_FILE),
    JSON.stringify({
      format: 'ia-workspace-locations-2',
      workspaces: [{ id: 'legacy', root: linkWs, added: '2026-12-29T00:00:00.000Z' }],
    }),
  );
  const beforeRepair = await run(['workspaces', 'registered', '--json'], { env: env3 });
  expect(JSON.parse(beforeRepair.stdout).workspaces[0]?.state).toBe('unreadable');
  const repaired = await run(['workspaces', 'register', realWs, '--yes', '--json'], { env: env3 });
  expect(repaired.exitCode, repaired.stderr).toBe(0);
  expect(JSON.parse(repaired.stdout)).toMatchObject({
    status: 'registered',
    workspace: { id: 'legacy', root: realWs, state: 'present' },
  });

  // Format-2 row whose existing id contains a space (`my apps`) and whose stored path is a symlink or has a
  // trailing slash is repaired to the real path while keeping its existing id (`5095400679`).
  const { home: at4, env: env4 } = home();
  mkdirSync(at4, { recursive: true });
  writeFileSync(
    resolve(at4, REGISTRY_FILE),
    JSON.stringify({
      format: 'ia-workspace-locations-2',
      workspaces: [{ id: 'my apps', root: linkWs, added: '2026-12-29T00:00:00.000Z' }],
    }),
  );
  const repairSpaced = await run(['workspaces', 'register', linkWs, '--yes', '--json'], { env: env4 });
  expect(repairSpaced.exitCode, repairSpaced.stdout + repairSpaced.stderr).toBe(0);
  expect(JSON.parse(repairSpaced.stdout)).toMatchObject({
    status: 'registered',
    workspace: { id: 'my apps', root: realWs, state: 'present' },
  });

  const conflict = await run(['workspaces', 'register', realWs, '--id', 'new-id', '--yes'], {
    env: env4,
    isTTY: true,
    columns: 30,
  });
  expect(conflict.exitCode).toBe(3);
  expect(conflict.stdout + conflict.stderr).toContain('ia workspaces unregister "my apps"');

  // Trailing-slash variant for `my apps`: also repairs cleanly without rejecting the space-containing id.
  writeFileSync(
    resolve(at4, REGISTRY_FILE),
    JSON.stringify({
      format: 'ia-workspace-locations-2',
      workspaces: [{ id: 'my apps', root: `${realWs}/`, added: '2026-12-29T00:00:00.000Z' }],
    }),
  );
  const repairTrailingSlash = await run(['workspaces', 'register', realWs, '--yes', '--json'], { env: env4 });
  expect(repairTrailingSlash.exitCode, repairTrailingSlash.stdout + repairTrailingSlash.stderr).toBe(0);
  expect(JSON.parse(repairTrailingSlash.stdout)).toMatchObject({
    status: 'registered',
    workspace: { id: 'my apps', root: realWs, state: 'present' },
  });

  // Multiple rows pointing to the same folder (canonical `r` + unreadable symlink `l`): `register <link> --yes`
  // checks ALL matching rows and repairs `l` (instead of stopping silently at `r`), `--id r` names `row l for this
  // folder is still unreadable`, includes the target folder path in the advised command even from another cwd, and
  // reports `l`'s door state (`unreadable`) consistently in `--json` (`5097093685`).
  const { home: at5, env: env5 } = home();
  mkdirSync(at5, { recursive: true });
  const otherCwdWs = realpathSync.native(workspaceAt(resolve(scratch('other-cwd-ws'), 'cwdws')));
  writeFileSync(
    resolve(at5, REGISTRY_FILE),
    JSON.stringify({
      format: 'ia-workspace-locations-2',
      workspaces: [
        { id: 'r', root: realWs, label: 'R lab', added: '2026-12-29T00:00:00.000Z' },
        { id: 'l', root: linkWs, added: '2026-12-29T00:00:00.000Z' },
      ],
    }),
  );
  const explicitR = await run(['workspaces', 'register', linkWs, '--id', 'r', '--yes'], {
    cwd: otherCwdWs,
    isTTY: true,
    columns: 30,
    env: env5,
  });
  expect(explicitR.exitCode, explicitR.stderr).toBe(0);
  expect(flat(explicitR.stdout)).toContain('row l for this folder is still unreadable');
  expect(explicitR.stdout).toContain(
    `ia workspaces register ${inertCommandRoot(realWs) ? quoteCommandRoot(realWs) : '.'}`,
  );
  expect(explicitR.stdout).toContain('ia workspaces unregister <id>');

  const explicitRJson = await run(['workspaces', 'register', linkWs, '--id', 'r', '--yes', '--json'], {
    cwd: otherCwdWs,
    env: env5,
  });
  expect(explicitRJson.exitCode, explicitRJson.stderr).toBe(0);
  expect(JSON.parse(explicitRJson.stdout)).toMatchObject({
    status: 'already',
    workspace: { id: 'r', state: 'present' },
    unreadableRows: [{ id: 'l', state: 'unreadable' }],
  });

  // `--label "R lab"` is accepted when ANY existing row for `<folder>` carries that label, in BOTH row orders (`5097093676`).
  const labelFirstOrder = await run(['workspaces', 'register', realWs, '--label', 'R lab', '--yes', '--json'], {
    env: env5,
  });
  expect(labelFirstOrder.exitCode, labelFirstOrder.stdout + labelFirstOrder.stderr).toBe(0);
  expect(JSON.parse(labelFirstOrder.stdout)).toMatchObject({
    status: 'already',
    workspace: { id: 'r', label: 'R lab', state: 'present' },
    unreadableRows: [{ id: 'l', state: 'unreadable' }],
  });

  writeFileSync(
    resolve(at5, REGISTRY_FILE),
    JSON.stringify({
      format: 'ia-workspace-locations-2',
      workspaces: [
        { id: 'l', root: linkWs, added: '2026-12-29T00:00:00.000Z' },
        { id: 'r', root: realWs, label: 'R lab', added: '2026-12-29T00:00:00.000Z' },
      ],
    }),
  );
  const labelSecondOrder = await run(['workspaces', 'register', realWs, '--label', 'R lab', '--yes', '--json'], {
    env: env5,
  });
  expect(labelSecondOrder.exitCode, labelSecondOrder.stdout + labelSecondOrder.stderr).toBe(0);
  expect(JSON.parse(labelSecondOrder.stdout)).toMatchObject({
    status: 'already',
    workspace: { id: 'r', label: 'R lab', state: 'present' },
    unreadableRows: [{ id: 'l', state: 'unreadable' }],
  });

  // Format-1 registry with canonical `r` + symlink `l1`: `l1` is `present` in `registered`, so `--id r` does NOT
  // falsely call `l1` unreadable (`5097093685`).
  const { home: at6, env: env6 } = home();
  mkdirSync(at6, { recursive: true });
  writeFileSync(
    resolve(at6, REGISTRY_FILE),
    JSON.stringify({
      format: 1,
      locations: {
        r: { path: realWs },
        l1: { path: linkWs },
      },
    }),
  );
  const f1ExplicitR = await run(['workspaces', 'register', linkWs, '--id', 'r', '--yes'], { env: env6 });
  expect(f1ExplicitR.exitCode, f1ExplicitR.stderr).toBe(0);
  expect(flat(f1ExplicitR.stdout)).not.toContain('still unreadable');
  const f1ExplicitRJson = await run(['workspaces', 'register', linkWs, '--id', 'r', '--yes', '--json'], {
    env: env6,
  });
  expect(f1ExplicitRJson.exitCode, f1ExplicitRJson.stderr).toBe(0);
  expect(JSON.parse(f1ExplicitRJson.stdout)).not.toHaveProperty('unreadableRows');

  const repairMulti = await run(['workspaces', 'register', linkWs, '--yes', '--json'], { env: env5 });
  expect(repairMulti.exitCode, repairMulti.stdout + repairMulti.stderr).toBe(0);
  expect(JSON.parse(repairMulti.stdout)).toMatchObject({
    status: 'registered',
    workspace: { id: 'l', root: realWs, state: 'present' },
  });
  const listedAfterMulti = JSON.parse((await run(['workspaces', 'registered', '--json'], { env: env5 })).stdout) as {
    workspaces: { id: string; state: string }[];
  };
  expect(listedAfterMulti.workspaces.every((w) => w.state === 'present')).toBe(true);
}, 30_000);
