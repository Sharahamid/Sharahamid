// Copies the face-detection engine and font files into web/vendor.
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');
const out = join(root, 'vendor');
mkdirSync(join(out, 'wasm'), { recursive: true });
mkdirSync(join(out, 'fonts'), { recursive: true });

const mp = join(nm, '@mediapipe/tasks-vision');
cpSync(join(mp, 'vision_bundle.mjs'), join(out, 'vision_bundle.mjs'));
for (const f of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']) {
  cpSync(join(mp, 'wasm', f), join(out, 'wasm', f));
}
for (const w of [400, 500, 600, 700, 800]) {
  const f = `plus-jakarta-sans-latin-${w}-normal.woff2`;
  cpSync(join(nm, '@fontsource/plus-jakarta-sans/files', f), join(out, 'fonts', f));
}
console.log('vendor files copied to', out);
