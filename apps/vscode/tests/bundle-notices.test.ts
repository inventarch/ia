import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('records both bundled versions and their own notices across nested module-type manifests', () => {
  const root = mkdtempSync(join(tmpdir(), 'ia-vscode-bundle-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'inventarch-ia' }));
    for (const [entry, version] of [
      ['extension', '1.0.0'],
      ['server', '2.0.0'],
    ] as const) {
      const directory = join(root, 'src', entry, 'node_modules', 'shared');
      mkdirSync(join(directory, 'lib'), { recursive: true });
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'shared', version, license: 'MIT' }));
      writeFileSync(join(directory, 'LICENSE'), `License for shared ${version}`);
      writeFileSync(join(directory, 'lib', 'package.json'), '{"type":"module"}');
      writeFileSync(join(directory, 'lib', 'value.js'), `export default ${JSON.stringify(version)};`);
      writeFileSync(
        join(root, 'src', `${entry}.ts`),
        `export { default } from './${entry}/node_modules/shared/lib/value.js';`,
      );
    }
    execFileSync(process.execPath, [resolve(import.meta.dirname, '../build.mjs')], { cwd: root });
    const notices = readFileSync(join(root, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
    for (const version of ['1.0.0', '2.0.0']) {
      expect(notices).toContain(`shared@${version}\nDeclared license: MIT\nLicense for shared ${version}`);
    }
    const build = resolve(import.meta.dirname, '../build.mjs');
    execFileSync(process.execPath, [build, '--check-notices'], { cwd: root });
    const inventory = join(root, 'THIRD_PARTY_NOTICES.txt');
    writeFileSync(inventory, 'stale inventory');
    expect(() => execFileSync(process.execPath, [build, '--check-notices'], { cwd: root, stdio: 'pipe' })).toThrow(
      /THIRD_PARTY_NOTICES.txt differs from the bundled dependencies/,
    );
    expect(readFileSync(inventory, 'utf8')).toBe('stale inventory');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
