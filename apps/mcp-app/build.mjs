import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = import.meta.dirname;
const outDir = resolve(root, 'dist');
mkdirSync(outDir, { recursive: true });

const jsResult = await build({
  entryPoints: [resolve(root, 'ui/main.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022', 'chrome120', 'safari17'],
  platform: 'browser',
  write: false,
  logLevel: 'warning',
});

const css = readFileSync(resolve(root, 'ui/styles.css'), 'utf8');
const js = jsResult.outputFiles[0]?.text ?? '';
if (js.length === 0) throw new Error('UI bundle produced empty output');

// Prevent premature </script> termination inside the inline HTML script block.
const safeJs = js.replaceAll('</script', '<\\/script');
const safeCss = css.replaceAll('</style', '<\\/style');

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>InventArch Context Explorer</title>
<style>
${safeCss}
</style>
</head>
<body>
<div id="app"></div>
<script>
${safeJs}
</script>
</body>
</html>
`;

const target = resolve(outDir, 'app.html');
writeFileSync(target, html, 'utf8');
const bytes = Buffer.byteLength(html, 'utf8');
if (bytes > 9 * 1024 * 1024) {
  throw new Error(`Bundled MCP App HTML exceeds safe budget: ${bytes} bytes`);
}
process.stdout.write(`Built ${target} (${(bytes / 1024).toFixed(1)} KiB)\n`);
