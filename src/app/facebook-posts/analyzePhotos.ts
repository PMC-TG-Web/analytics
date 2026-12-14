import type { PhotoScores } from '@/lib/plannerPhotoRecommendation';

export function createPhotoAnalyzer(signal: AbortSignal) {
  const worker = new Worker('/planner-vision/worker-v1.mjs', { type: 'module' });
  return {
    close() { worker.terminate(); },
    analyze(ids: string[], progress: (n: number) => void): Promise<PhotoScores[]> {
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        const abort = () => finish(signal.reason);
        const timer = window.setTimeout(() => finish(new Error('Photo analysis timed out. Resume the review to try again.')), 120000);
        function finish(error?: Error, results?: PhotoScores[]) {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          worker.onmessage = null;
          worker.onerror = null;
          if (error) reject(error); else resolve(results || []);
        }
        signal.addEventListener('abort', abort, { once: true });
        worker.onmessage = ({ data }) => {
          if (data.progress) progress(data.progress);
          else if (Array.isArray(data.results)) finish(undefined, data.results);
          else finish(Object.assign(new Error(data.error || 'Photo analysis failed.'), { status: data.status, retryAfter: data.retryAfter }));
        };
        worker.onerror = () => finish(new Error('The visual model could not load. Resume the review to try again.'));
        worker.postMessage(ids);
      });
    },
  };
}
