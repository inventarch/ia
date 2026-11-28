const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const p = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (!p.private && p.scripts?.build === 'tsc -p tsconfig.json') {
  const out = path.resolve('dist');
  if (path.dirname(out) !== process.cwd()) throw Error('Unexpected output directory');
  fs.rmSync(out, { recursive: true, force: true });
  const compiler = path.join(process.env.RUNNER_TEMP, 'ts-old/node_modules/typescript/bin/tsc');
  execFileSync(process.execPath, [compiler, '-p', 'tsconfig.json'], { stdio: 'inherit' });
  console.log('Built with TypeScript 5.9.3:', p.name);
}
