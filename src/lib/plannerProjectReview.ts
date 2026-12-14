import type { PhotoScores } from './plannerPhotoRecommendation';
import type { ProjectPhoto } from './procorePlannerPhotos';

export const projectPhotoTransferSize = 6;

export type InventoryPhoto = ProjectPhoto & { sourceId: string; stored: boolean };
export type PhotoInventoryPage = { photos: InventoryPhoto[]; hasMore: boolean; skipped: number; fingerprint: string };

export function newProjectReview() {
  return {
    page: 1, indexed: false, offset: 0, skipped: 0,
    photos: [] as (InventoryPhoto & { page: number })[],
    sources: new Set<string>(), fingerprints: new Set<string>(), scores: [] as PhotoScores[],
  };
}

type Review = ReturnType<typeof newProjectReview>;
type ReviewIO = {
  inventory: (page: number) => Promise<PhotoInventoryPage>;
  importPhotos: (page: number, ids: string[]) => Promise<{ photos: ProjectPhoto[] }>;
  analyze: (ids: string[], progress: (current: number) => void) => Promise<PhotoScores[]>;
  progress: (message: string) => void;
  signal: AbortSignal;
};

export async function reviewWholeProject(state: Review, io: ReviewIO) {
  const { signal, progress } = io;
  while (!state.indexed) {
    signal.throwIfAborted();
    progress(`Finding project photos… ${state.photos.length} found.`);
    const batch = await io.inventory(state.page);
    signal.throwIfAborted();
    if (batch.hasMore && state.fingerprints.has(batch.fingerprint)) throw new Error('Procore repeated a photo page. Resume to retry it.');
    state.fingerprints.add(batch.fingerprint);
    for (const photo of batch.photos) {
      if (state.sources.has(photo.sourceId)) continue;
      state.photos.push({ ...photo, page: state.page });
      state.sources.add(photo.sourceId);
    }
    state.skipped += batch.skipped;
    state.page++;
    state.indexed = !batch.hasMore;
  }
  while (state.offset < state.photos.length) {
    signal.throwIfAborted();
    const page = state.photos[state.offset].page;
    // Keep each transfer inside its source page and the server's bounded copy request.
    const group = state.photos.slice(state.offset, state.offset + projectPhotoTransferSize).filter(photo => photo.page === page);
    const missing = group.filter(photo => !photo.stored);
    const report = (current: number) => progress(`Reviewing project photos · ${state.offset + current} of ${state.photos.length}`);
    report(0);
    if (missing.length) {
      const batch = await io.importPhotos(page, missing.map(p => p.id));
      signal.throwIfAborted();
      const imported = new Set(batch.photos.map(p => p.id));
      for (const photo of missing) photo.stored = imported.has(photo.id);
    }
    const readable = group.filter(p => p.stored);
    const scores = readable.length ? await io.analyze(readable.map(p => p.id), report) : [];
    signal.throwIfAborted();
    state.scores.push(...scores);
    state.skipped += group.length - scores.length;
    state.offset += group.length;
    report(0);
  }
}
