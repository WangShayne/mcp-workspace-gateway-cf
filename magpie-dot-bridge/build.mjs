import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('./', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const portable = join(root, '.local', 'portable', 'dot-bridge');

const icon = 'data:image/svg+xml;base64,' + readFileSync(join(src, 'icon.svg')).toString('base64');
const manifest = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
manifest.magpie.icon = icon;
delete manifest.scripts;

const indexCode = readFileSync(join(src, 'index.mjs'), 'utf8')
  .replace("/* LOGO */'inline-at-build'", () => JSON.stringify(icon));

mkdirSync(portable, { recursive: true });
for (const item of ['sessions.mjs', 'models.json', 'README.md', 'icon.svg', 'icons']) {
  cpSync(join(src, item), join(portable, item), { recursive: true });
}
writeFileSync(join(portable, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(portable, 'index.mjs'), indexCode);
console.log('Built portable Magpie plugin (zero external deps):', portable);
