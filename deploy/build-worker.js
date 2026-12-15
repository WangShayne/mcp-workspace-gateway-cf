import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const outDir = join(root, 'dist');
const outFile = join(outDir, 'worker.mjs');

mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [join(root, 'src', 'worker.js')],
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['workerd', 'worker', 'browser', 'module', 'import'],
  target: 'es2022',
  minify: true,
  external: ['cloudflare:*', 'node:*'],
  loader: {
    '.html': 'text',
    '.json': 'json'
  }
});

const sizeKiB = (statSync(outFile).size / 1024).toFixed(1);
console.log(`Built standalone Cloudflare Worker bundle: ${outFile} (${sizeKiB} KiB)`);
