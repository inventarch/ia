import { build } from 'esbuild';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, parse } from 'node:path';
const common = {
  bundle: true,
  sourcemap: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['vscode'],
  // minimatch's default entry pre-bundles its dependencies without carrying their notices; bundle the raw entry so
  // esbuild's metafile records every shipped dependency in THIRD_PARTY_NOTICES.txt.
  alias: { minimatch: 'minimatch/raw' },
  logLevel: 'warning',
};
const bundles = [];
bundles.push(
  await build({ ...common, metafile: true, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.cjs' }),
);
bundles.push(await build({ ...common, metafile: true, entryPoints: ['src/server.ts'], outfile: 'dist/server.cjs' }));
const packages = new Map();
for (const input of bundles.flatMap((b) => Object.keys(b.metafile.inputs))) {
  let directory = dirname(resolve(input));
  while (directory !== parse(directory).root) {
    const path = resolve(directory, 'package.json');
    if (existsSync(path)) {
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      if (manifest.name) {
        const key = `${manifest.name}@${manifest.version}`;
        if (manifest.name === 'inventarch-ia' || packages.has(key)) break;
        const notices = readdirSync(directory)
          .filter((name) => /^(licen[cs]e|notice|copyright)(\.|$)/i.test(name))
          .sort();
        packages.set(key, {
          name: manifest.name,
          version: manifest.version,
          license: manifest.license ?? 'Not declared',
          notices: notices.map((name) => readFileSync(resolve(directory, name), 'utf8')).join('\n\n'),
        });
        break;
      }
    }
    directory = dirname(directory);
  }
}
const noticeFile = 'THIRD_PARTY_NOTICES.txt';
const inventory =
  'Bundled dependency inventory. No license for InventArch source is granted by this inventory.\n\n' +
  [...packages.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
    .map((p) => `${p.name}@${p.version}\nDeclared license: ${p.license}\n${p.notices}`)
    .join('\n\n----------------------------------------\n\n');
if (process.argv.includes('--check-notices')) {
  if (!existsSync(noticeFile) || readFileSync(noticeFile, 'utf8') !== inventory) {
    throw new Error(
      `${noticeFile} differs from the bundled dependencies. Run pnpm --filter inventarch-ia build and commit the generated inventory. Bundled: ${[...packages.keys()].sort().join(', ')}`,
    );
  }
} else {
  writeFileSync(noticeFile, inventory);
}
