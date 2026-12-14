import assert from 'node:assert/strict';
import test from 'node:test';
import { newProjectReview, reviewWholeProject } from '../src/lib/plannerProjectReview.ts';
import { recommendProjectPost } from '../src/lib/plannerPhotoRecommendation.ts';
import subjects from '../src/lib/plannerPhotoSubjects.json' with { type: 'json' };

const photo = id => ({ id: String(id), sourceId: String(id), stored: id % 2 === 0, photoDate: null, name: 'Photo ' + id });
const page = (photos, hasMore, fingerprint, skipped = 0) => ({ photos, hasMore, fingerprint, skipped });
function inputs(inventory) {
  return { inventory, importPhotos: async (_page, ids) => ({ photos: ids.map(id => photo(Number(id))) }),
    progress: () => {}, signal: new AbortController().signal,
    analyze: async ids => ids.map(id => ({ id, scores: subjects.map(s => s.id === 'floor' && Number(id) > 500 ? .9 : .2), embedding: [1, 0] })) };
}
test('511 photos participate, including the oldest page, across overlap, ineligible pages and a terminal page', async () => {
  const state = newProjectReview();
  const photos = Array.from({ length: 511 }, (_, i) => photo(i + 1));
  const pages = [page([], true, 'ineligible', 5)];
  for (let i = 0; i < photos.length; i += 100) {
    pages.push(page(photos.slice(Math.max(0, i - 1), i + 100), true, String(i)));
  }
  pages.push(page([], false, 'end'));
  const io = inputs(async n => pages[n - 1]);
  const imported = [];
  io.importPhotos = async (n, ids) => {
    assert.ok(ids.length > 0 && ids.length <= 6);
    assert.ok(ids.every(id => pages[n - 1].photos.some(p => p.id === id)));
    imported.push(...ids); return { photos: ids.map(id => photo(Number(id))) };
  };
  await reviewWholeProject(state, io);
  assert.equal(state.photos.length, 511);
  assert.equal(state.scores.length, 511);
  assert.equal(state.skipped, 5);
  assert.equal(imported.length, 256);
  assert.equal(new Set(imported).size, 256);
  assert.match(recommendProjectPost('Giant', state.scores).caption, /concrete floor/);
  assert.ok(Number(recommendProjectPost('Giant', state.scores).photoIds[0]) > 500);
});

test('quota interruption resumes the unfinished group and counts a missing image once', async () => {
  const state = newProjectReview(), photos = Array.from({ length: 13 }, (_, i) => photo(i + 1));
  const io = inputs(async n => n === 1 ? page(photos, true, 'first') : page([], false, 'end'));
  let blocked = true;
  io.importPhotos = async (_page, ids) => {
    if (ids.includes('7') && blocked) throw Object.assign(new Error('busy'), { status: 429 });
    return { photos: ids.filter(id => id !== '13').map(id => photo(Number(id))) };
  };
  await assert.rejects(reviewWholeProject(state, io), { status: 429 });
  assert.equal(state.offset, 6);
  blocked = false;
  await reviewWholeProject(state, io);
  assert.equal(new Set(state.scores.map(p => p.id)).size, 12);
  assert.equal(state.scores.length, 12);
  assert.equal(state.skipped, 1);
});
test('a repeated upstream page cannot produce a false complete recommendation', async () => {
  const state = newProjectReview(), io = inputs(async () => page([photo(1)], true, 'same'));
  await assert.rejects(reviewWholeProject(state, io), /repeated/);
  assert.equal(state.indexed, false);
  assert.equal(state.photos.length, 1);
});
test('pausing an in-flight review leaves that group available on resume', async () => {
  const controller = new AbortController(), state = newProjectReview();
  const io = inputs(async () => page([photo(2)], false, 'last'));
  io.signal = controller.signal;
  io.analyze = async () => { controller.abort(); return []; };
  await assert.rejects(reviewWholeProject(state, io), { name: 'AbortError' });
  assert.equal(state.offset, 0);
  await reviewWholeProject(state, inputs(async () => assert.fail('should resume after inventory')));
  assert.equal(state.scores.length, 1);
});
