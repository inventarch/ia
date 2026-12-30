/**
 * WIR-4 CLI tests: base-gated `ia init` placeholder (`3.5.0+` vs `<= 3.4.0`), `ia position` human + `--json`
 * rendering (including `terminalSafe` escaping), `ia read` enriched `@workspace` and `@work-kind` bodies,
 * fail-closed invalid-revision withholding, and byte-for-byte parity with `@inventarch/runtime` `Door`.
 */
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Door, PURPOSE_UNSET_PLACEHOLDER } from '@inventarch/runtime';
import type { ReadBody } from '@inventarch/runtime';
import {
  baseSupportsWorkspacePurpose,
  collectInit,
  gitIn,
  PIN_PATH,
  readBase,
  readBases,
  starterRecords,
} from '../src/init.js';
import { readEnvelope } from '../src/read.js';
import { cleanup, cli, run, scratch } from './workspace-fixture.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
afterAll(cleanup);

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const WORK_KINDS = `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Author architectural decisions for the demo repository."
    answers "How are technical trade-offs recorded?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision, principle]
    keeps [decision]
    read-sources [".ia/src @authored"]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Decision captures context, choice and trade-offs."

@work-kind design-note
  meaning
    says "Produce Markdown design notes for proposals."
    answers "How are non-record proposals reviewed?"
  owner
    workspace @workspace demo
    local-id design-note
  knowledge
    reads [decision]
    keeps []
  delivery
    artifact-type "markdown design note"
    artifact-set @artifact-set product-definition
    destination "docs/designs/"
    acceptance "Design note passes editorial review."
`;

let base = '';
beforeAll(async () => {
  base = resolve(scratch('wir4-cli-base'), 'demo');
  const init = await run(['init', base, '--apply', '--yes', '--host', 'none', '--json']);
  expect(init.exitCode, init.stdout).toBe(0);
  cpSync(resolve(cli, 'tests/fixtures/composition-workspace'), base, { recursive: true });
});

function workspace(edit: (root: string) => void = () => {}): string {
  const root = resolve(scratch('wir4-cli'), 'demo');
  cpSync(base, root, { recursive: true });
  edit(root);
  return root;
}

describe('WIR-4 CLI init placeholder, position and read consumers', () => {
  it('emits __IA_PURPOSE_UNSET__ on 3.5.0+ bases with exactly 3 starter records and omits it on <= 3.4.0 bases', async () => {
    const currentBase = readBase(cli);
    expect(baseSupportsWorkspacePurpose(cli, currentBase)).toBe(true);

    // Folder name (`payments-billing`) is NEVER inferred into purpose.says.
    const freshRoot = resolve(scratch('wir4-init-350'), 'payments-billing');
    mkdirSync(freshRoot, { recursive: true });
    const applied = await run(['init', freshRoot, '--apply', '--yes', '--host', 'none', '--json']);
    expect(applied.exitCode, applied.stdout).toBe(0);
    const body = JSON.parse(applied.stdout);
    expect(body.applied.authored).toHaveLength(3);
    expect(body.applied.purposePlaceholder).toBe(PURPOSE_UNSET_PLACEHOLDER);
    const wsText = readFileSync(resolve(freshRoot, '.ia/src/workspace.ia'), 'utf8');
    expect(wsText).toContain(`  purpose\n    says "${PURPOSE_UNSET_PLACEHOLDER}"\n`);
    expect(wsText).not.toContain('purpose\n    says "payments-billing');

    // Fresh `ia init --system --apply` packs cleanly with a `^3.4.0` range in `.ia/release.json` because
    // `.ia/src/workspace.ia` (which holds the 3.5.0 placeholder) is not shipped in the kit archive (#447 + #452).
    const sysRoot = resolve(scratch('wir4-init-sys-340'), 'kit-demo');
    mkdirSync(sysRoot, { recursive: true });
    const sysInit = await run(['init', sysRoot, '--system', '--apply', '--yes', '--host', 'none', '--json']);
    expect(sysInit.exitCode, sysInit.stdout).toBe(0);
    const relPath = resolve(sysRoot, '.ia/release.json');
    const rel = JSON.parse(readFileSync(relPath, 'utf8'));
    rel.dependencies.find((dep: { id: string }) => dep.id === 'inventarch/language').range = '^3.4.0';
    writeFileSync(relPath, JSON.stringify(rel, null, 2) + '\n', 'utf8');
    const sysPack = await run(['pack', '--root', sysRoot, '--descriptor', '.ia/release.json', '--json']);
    expect(sysPack.exitCode, sysPack.stdout + sysPack.stderr).toBe(0);
    expect(JSON.parse(sysPack.stdout)).toMatchObject({ status: 'packed' });

    // Human init prints an actionable warning telling the owner to replace the placeholder.
    const humanRoot = resolve(scratch('wir4-init-human'), 'human-demo');
    mkdirSync(humanRoot, { recursive: true });
    const human = await run(['init', humanRoot, '--apply', '--yes', '--host', 'none']);
    expect(human.exitCode, human.stdout).toBe(0);
    expect(human.stdout.replace(/\s+/g, ' ')).toContain(PURPOSE_UNSET_PLACEHOLDER);

    // Older carried base (<= 3.4.0) reports baseSupportsWorkspacePurpose === false and omits `purpose`.
    const oldBase = readBases(cli).find((candidate) => candidate.pin.version === '3.4.0');
    expect(oldBase).toBeDefined();
    expect(baseSupportsWorkspacePurpose(cli, oldBase!)).toBe(false);
    expect(starterRecords('legacy', oldBase!.systems, [], false)).not.toContain('purpose');

    // Cloned packageRoot pinning 3.4.0 produces a 3-record starter without `purpose`.
    const oldPkg = resolve(scratch('wir4-old-pkg'), 'pkg');
    cpSync(resolve(cli, 'assets'), resolve(oldPkg, 'assets'), { recursive: true });
    writeFileSync(resolve(oldPkg, PIN_PATH), JSON.stringify(oldBase!.pin, null, 2) + '\n', 'utf8');
    const oldTarget = resolve(scratch('wir4-init-340'), 'legacy-app');
    mkdirSync(oldTarget, { recursive: true });
    const oldPlan = collectInit({
      root: oldTarget,
      host: 'none',
      packageRoot: oldPkg,
      git: gitIn(oldTarget, {}),
    });
    expect(oldPlan.starter.records).toHaveLength(3);
    const oldStarter = oldPlan.starter.files.find((f) => f.path === '.ia/src/workspace.ia')!.text;
    expect(oldStarter).not.toContain('purpose');
    expect(oldStarter).not.toContain(PURPOSE_UNSET_PLACEHOLDER);
  });

  it('renders workspace purpose and work-kinds on ia position and ia read with Door parity and terminalSafe escaping', async () => {
    const root = workspace((dir) => {
      const wsFile = resolve(dir, '.ia/src/workspace.ia');
      const wsText = readFileSync(wsFile, 'utf8').replace(
        '  composition\n',
        '  purpose\n    says "Own architecture \\u001b[31mdemo\\u001b[0m records."\n    select-when "Architecture changes."\n    avoid-when "Unrelated edits."\n  composition\n',
      );
      writeFileSync(wsFile, wsText, 'utf8');
      writeFileSync(resolve(dir, '.ia/src/work-kinds.ia'), WORK_KINDS, 'utf8');
    });

    // Capture succeeds on the 2-kind workspace.
    const cap = await run(['capture', '--root', root, '--json']);
    expect(cap.exitCode, cap.stdout).toBe(0);

    // ia position --json matches runtime Door byte-for-byte.
    const posJson = await run(['position', '--root', root, '--json']);
    expect(posJson.exitCode, posJson.stdout).toBe(0);
    const posEnv = JSON.parse(posJson.stdout);
    const door = new Door(root, { cache: false });
    try {
      const doorPos = door.request({ operation: 'position', params: {} });
      expect(doorPos.ok).toBe(true);
      if (doorPos.ok) {
        expect(posEnv.body).toEqual((doorPos.result as { body: unknown }).body);
        expect(posEnv.digest).toBe((doorPos.result as { digest: string }).digest);
      }

      // Seated on @work-kind gives both body.workKind and body.workspacePurpose.
      const wkId = 'workspace-system/definition/work-kind/decision-draft';
      const posWkJson = await run(['position', '--seat', wkId, '--root', root, '--json']);
      expect(posWkJson.exitCode, posWkJson.stdout).toBe(0);
      const posWkEnv = JSON.parse(posWkJson.stdout);
      expect(posWkEnv.body.workKind).toMatchObject({
        id: wkId,
        localId: 'decision-draft',
        delivery: { kind: 'words', words: ['decision'] },
      });
      expect(posWkEnv.body.workspacePurpose.workKinds.map((k: { localId: string }) => k.localId)).toEqual([
        'decision-draft',
        'design-note',
      ]);

      // Human ia position renders sections and escapes terminal control sequences via terminalSafe().
      const posHuman = await run(['position', '--root', root]);
      expect(posHuman.exitCode, posHuman.stdout).toBe(0);
      expect(posHuman.stdout).toContain('Workspace purpose');
      expect(posHuman.stdout).toContain('Work kinds');
      expect(posHuman.stdout).toContain('demo#decision-draft');
      expect(posHuman.stdout).toContain('demo#design-note');
      expect(posHuman.stdout).not.toContain('\u001b[');

      // ia read on @workspace and @work-kind matches runtime Door byte-for-byte with certified: false.
      const wsId = 'workspace-system/definition/workspace/demo';
      for (const locator of [wsId, wkId, '.ia/src/work-kinds.ia:4']) {
        const cliRead = await run(['read', locator, '--root', root, '--json']);
        expect(cliRead.exitCode, cliRead.stdout).toBe(0);
        const cliEnv = JSON.parse(cliRead.stdout);
        const doorRead = door.request({ operation: 'read', params: { locator } });
        expect(doorRead.ok).toBe(true);
        if (doorRead.ok) {
          expect(cliEnv).toEqual(readEnvelope(doorRead.result as ReadBody));
        }
        expect(cliEnv.certified).toBe(false);
        expect(cliEnv.digest).toBe(sha256(cliEnv.body));
      }
    } finally {
      door.close();
    }
  });

  it('withholds work-kind discovery on ia position and ia read when a sibling @work-kind fails admission', async () => {
    const root = workspace((dir) => {
      const wsFile = resolve(dir, '.ia/src/workspace.ia');
      writeFileSync(
        wsFile,
        readFileSync(wsFile, 'utf8').replace(
          '  composition\n',
          '  purpose\n    says "Own architecture decisions."\n  composition\n',
        ),
        'utf8',
      );
      writeFileSync(
        resolve(dir, '.ia/src/work-kinds.ia'),
        `${WORK_KINDS}\n@work-kind bad-one\n  meaning\n    says "Broken."\n    answers "Why?"\n  owner\n    workspace @workspace demo\n    local-id broken-kind\n  knowledge\n    reads [decision]\n    keeps []\n  delivery\n    words []\n    destination ".ia/src/"\n    acceptance "Never."\n`,
        'utf8',
      );
    });

    const posJson = await run(['position', '--root', root, '--json']);
    expect(posJson.exitCode, posJson.stdout).toBe(0);
    const posBody = JSON.parse(posJson.stdout).body;
    expect(posBody.workspacePurpose.status).toBe('invalid-revision');
    expect(posBody.workspacePurpose.workKinds).toEqual([]);
    expect(posBody.workspacePurpose.invalidFindings).toHaveLength(1);

    const posHuman = await run(['position', '--root', root]);
    expect(posHuman.exitCode, posHuman.stdout).toBe(0);
    expect(posHuman.stdout).toContain('Work kinds (withheld: invalid workspace revision)');

    const readWs = await run(['read', 'workspace-system/definition/workspace/demo', '--root', root, '--json']);
    expect(readWs.exitCode, readWs.stdout).toBe(0);
    const readWsBody = JSON.parse(readWs.stdout).body as string;
    expect(readWsBody).toContain('status: invalid-revision');
    expect(readWsBody).not.toContain('decision-draft');

    // Direct `ia read` and `ia position --seat` on a valid sibling mark status unknown fail-closed.
    const wkId = 'workspace-system/definition/work-kind/decision-draft';
    const readSibling = await run(['read', wkId, '--root', root, '--json']);
    expect(readSibling.exitCode, readSibling.stdout).toBe(0);
    const readSiblingBody = JSON.parse(readSibling.stdout).body as string;
    expect(readSiblingBody).toContain('status: unknown (invalid workspace revision)');
    expect(readSiblingBody).not.toContain('status: active');

    const posSiblingJson = await run(['position', '--seat', wkId, '--root', root, '--json']);
    expect(posSiblingJson.exitCode, posSiblingJson.stdout).toBe(0);
    const posSiblingBody = JSON.parse(posSiblingJson.stdout).body;
    expect(posSiblingBody.workKind).toMatchObject({ status: 'unknown', revisionInvalid: true, retired: false });
    expect(posSiblingBody.workspacePurpose.status).toBe('invalid-revision');

    const posSiblingHuman = await run(['position', '--seat', wkId, '--root', root]);
    expect(posSiblingHuman.exitCode, posSiblingHuman.stdout).toBe(0);
    expect(posSiblingHuman.stdout).toContain('unknown (invalid workspace revision)');

    // Mistyped owner (`@workspace demoo`) superseding a valid kind in `demo`'s sources also closes `demo` (`5095714910`).
    const typoRoot = workspace((dir) => {
      const wsFile = resolve(dir, '.ia/src/workspace.ia');
      writeFileSync(
        wsFile,
        readFileSync(wsFile, 'utf8').replace(
          '  composition\n',
          '  purpose\n    says "Own architecture decisions."\n  composition\n',
        ),
        'utf8',
      );
      writeFileSync(
        resolve(dir, '.ia/src/work-kinds.ia'),
        `${WORK_KINDS}\n@work-kind decision-draft-v2\n  meaning\n    says "Replacement with mistyped owner."\n    answers "Why?"\n  owner\n    workspace @workspace demoo\n    local-id decision-draft-v2\n  knowledge\n    reads [decision]\n    keeps [decision]\n  delivery\n    words [decision]\n    destination ".ia/src/decisions/"\n    acceptance "Reviewed."\n  relationships\n    supersedes @work-kind decision-draft\n`,
        'utf8',
      );
    });
    const readTypoWs = await run(['read', 'workspace-system/definition/workspace/demo', '--root', typoRoot, '--json']);
    expect(readTypoWs.exitCode, readTypoWs.stdout).toBe(0);
    expect(JSON.parse(readTypoWs.stdout).body as string).toContain('status: invalid-revision');
    const readTypoOld = await run(['read', wkId, '--root', typoRoot, '--json']);
    expect(readTypoOld.exitCode, readTypoOld.stdout).toBe(0);
    expect(JSON.parse(readTypoOld.stdout).body as string).toContain('status: unknown (invalid workspace revision)');
  });
});
