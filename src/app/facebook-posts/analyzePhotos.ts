import type { PhotoScores } from '@/lib/plannerPhotoRecommendation';

export function analyzePhotos(ids: string[], progress: (number: number) => void): Promise<PhotoScores[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker('/planner-vision/worker-v1.mjs', { type: 'module' });
    const timer = window.setTimeout(() => finish('Photo analysis timed out. Retry to load the visual model again.'), 120000);
    function finish(error?: string, result?: PhotoScores[]) {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(new Error(error)); else resolve(result);
    }
    worker.onmessage = ({ data }) => {
      if (data.progress) progress(data.progress);
      else if (Array.isArray(data.results)) finish(undefined, data.results);
      else finish(data.error || 'Photo analysis failed.');
    };
    worker.onerror = () => finish('The visual model could not load. Refresh and try again.');
    worker.postMessage(ids);
  });
}
