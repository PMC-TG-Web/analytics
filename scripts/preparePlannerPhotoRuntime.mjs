import { copyFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const destination = resolve('public/planner-vision/ort-1.22.0');
mkdirSync(destination, { recursive: true });
for (const name of ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
  copyFileSync(join('node_modules/onnxruntime-web/dist', name), join(destination, name));
}
