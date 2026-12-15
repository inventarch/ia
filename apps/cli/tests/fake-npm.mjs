// Test double for npm (src/kits-package.ts). Each call's argv is appended to $IA_NPM_LOG when that is set. It never
// reaches a network.
// - `view <spec> --json` prints $FAKE_NPM_VIEW, a JSON manifest, with `version` set to the spec's exact version when it
//   names one, followed by spaces up to $FAKE_NPM_VIEW_BYTES bytes when that is set; with $FAKE_NPM_VIEW unset it prints
//   an npm E404 and exits 1.
// - `cache add <file>` copies that file into the content-addressed store of the cache `--cache` names, else of
//   $FAKE_NPM_CACHE, where npm's cacache keeps it
//   (`_cacache/content-v2/sha512/<h[0:2]>/<h[2:4]>/<h[4:]>`). A spec that is not an absolute path is a tarball the CLI
//   left npm to download: the fake refuses it.
// - `config get cache` prints $FAKE_NPM_CACHE.
// - With $FAKE_NPM_HANG naming the subcommand, it starts a child of its own, writes both pids to $FAKE_NPM_PIDS as JSON,
//   and neither ends by itself.
import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
const args = process.argv.slice(2);
if (process.env.IA_NPM_LOG) appendFileSync(process.env.IA_NPM_LOG, JSON.stringify(args) + '\n');
const fail = (message) => {
  process.stderr.write(`npm error ${message}\n`);
  process.exit(1);
};
if (process.env.FAKE_NPM_HANG === args[0]) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  const pids = process.env.FAKE_NPM_PIDS;
  writeFileSync(`${pids}.part`, JSON.stringify([process.pid, child.pid]));
  renameSync(`${pids}.part`, pids);
  await new Promise(() => setInterval(() => {}, 1000));
}
if (args[0] === 'config' && args[1] === 'get' && args[2] === 'cache') {
  process.stdout.write(`${process.env.FAKE_NPM_CACHE ?? ''}\n`);
  process.exit(0);
}
if (args[0] === 'cache' && args[1] === 'add') {
  const named = args.indexOf('--cache');
  const cache = named === -1 ? process.env.FAKE_NPM_CACHE : args[named + 1];
  if (!cache || !isAbsolute(args[2] ?? '')) fail(`the fake npm downloads nothing: ${args[2] ?? ''}`);
  const hex = createHash('sha512').update(readFileSync(args[2])).digest('hex');
  const target = join(cache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(args[2], target);
  process.exit(0);
}
const view = process.env.FAKE_NPM_VIEW;
if (args[0] !== 'view' || args[2] !== '--json' || !view)
  fail(`code E404 404 Not Found - GET https://registry.npmjs.org/${args[1] ?? ''}`);
const manifest = JSON.parse(view);
const exact = /@(\d+\.\d+\.\d+)$/.exec(args[1] ?? '');
const text = JSON.stringify(exact ? { ...manifest, version: exact[1] } : manifest, null, 2) + '\n';
process.stdout.write(text.padEnd(Number(process.env.FAKE_NPM_VIEW_BYTES ?? 0)));
