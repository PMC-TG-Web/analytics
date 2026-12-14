import * as ort from './ort-1.22.0/ort.wasm.min.mjs';

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = new URL('./ort-1.22.0/', self.location.href).href;
const size = 224;
const mean = [0.48145466, 0.4578275, 0.40821073];
const std = [0.26862954, 0.26130258, 0.27577711];
async function pixels(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const context = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    const side = Math.min(bitmap.width, bitmap.height);
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
    const rgba = context.getImageData(0, 0, size, size).data;
    const data = new Float32Array(3 * size * size);
    for (let i = 0; i < size * size; i++) {
      for (let channel = 0; channel < 3; channel++)
        data[channel * size * size + i] = (rgba[4 * i + channel] / 255 - mean[channel]) / std[channel];
    }
    return new ort.Tensor('float32', data, [1, 3, size, size]);
  } finally { bitmap.close(); }
}
// Only model scores are cached. The planner checks current project membership before each review.
let database;
function scoreDatabase() {
  return database ??= new Promise(resolve => {
    try {
      const request = indexedDB.open('planner-photo-scores-tinyclip-v1', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('scores', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function cachedScore(id, value) {
  const db = await scoreDatabase();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const transaction = db.transaction('scores', value ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('scores');
      const request = value ? store.put(value) : store.get(id);
      // A worker can be terminated as soon as it reports its last score.
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
let session;
self.onmessage = async ({ data: ids }) => {
  try {
    const results = [];
    for (const [index, id] of ids.entries()) {
      self.postMessage({ progress: index + 1 });
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid photo.');
      const saved = await cachedScore(id);
      if (saved && Array.isArray(saved.scores) && Array.isArray(saved.embedding)) { results.push(saved); continue; }
      session ??= await ort.InferenceSession.create(new URL('./job-photos-v1.onnx', self.location.href).href, { executionProviders: ['wasm'] });
      const response = await fetch('/api/facebook-posts/photos?size=thumb&id=' + id, { cache: 'no-store' });
      if (response.status === 404) continue;
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/jpeg')) {
        throw Object.assign(new Error('Photo unavailable.'), { status: response.status, retryAfter: Number(response.headers.get('retry-after')) });
      }
      const tensor = await pixels(await response.blob());
      const result = await session.run({ pixel_values: tensor });
      const score = { id, scores: Array.from(result.subject_scores.data), embedding: Array.from(result.image_embeds.data) };
      results.push(score);
      tensor.dispose();
      for (const value of Object.values(result)) value.dispose();
      await cachedScore(id, score);
    }
    self.postMessage({ results });
  } catch (error) { self.postMessage({ status: error.status, retryAfter: error.retryAfter,
    error: 'Photo analysis could not finish. Resume in a current browser with WebAssembly enabled.' }); }
};
