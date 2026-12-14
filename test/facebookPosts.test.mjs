import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { draftCaption, parsePost, validDay, weekStart } from '../src/lib/facebookPosts.ts';
import { prepareFacebookPhoto } from '../src/lib/facebookPhoto.ts';
import { saveFacebookPost, PlannerConflict } from '../src/lib/facebookPostStore.ts';
import { apiPagePermissions } from '../src/lib/independentPagePermissions.js';
import { expandAssignedPermissions } from '../src/lib/permissions.ts';
import { createPermissionCookieValue, verifyPermissionCookieValue } from '../src/lib/permissionCookie.ts';

const base = () => ({ id: randomUUID(), revision: 0, day: '2027-01-05', topic: ' Walkway ', angle: 'Job update',
  notes: 'The crew applied a broom finish.', caption: '', status: 'Draft', photoIds: [] });

test('the Monday planner covers the year boundary and rejects impossible dates', () => {
  assert.equal(weekStart('2027-01-03'), '2026-12-28');
  assert.equal(weekStart('2027-01-04'), '2027-01-04');
  assert.equal(validDay('2027-02-29'), false);
  assert.equal(validDay('2028-02-29'), true);
});
test('caption starters preserve the supplied facts and never invent a job detail', () => {
  const p = base();
  assert.equal(draftCaption(p.angle, p.topic, p.notes), 'A look at Walkway.\n\nThe crew applied a broom finish.');
  assert.equal(draftCaption('Crew spotlight', '', 'Joel'), '');
});
test('an incomplete draft can be saved, with a caption required for handoff statuses', () => {
  const p = base();
  assert.equal(parsePost(p).topic, 'Walkway');
  for (const values of [{ status: 'Ready' }, { status: 'Posted' }, { day: '2027-02-30' },
    { photoIds: Array(9).fill('a'.repeat(64)) }, { photoIds: ['bad'] }, { topic: ' ' }, { revision: -1 }])
    assert.equal(parsePost({ ...p, ...values }), null);
  assert.ok(parsePost({ ...p, status: 'Ready', caption: 'Hello', photoIds: ['b'.repeat(64)] }));
});
test('a retried save returns its revision and a stale conflicting edit is refused', async () => {
  const p = parsePost(base());
  const db = { facebookPhoto: { count: async () => 0 }, facebookPost: {
    createMany: async () => ({ count: 0 }), updateMany: async () => ({ count: 0 }),
    findUnique: async () => ({ ...p, revision: 1 }),
  } };
  assert.equal((await saveFacebookPost(db, p)).revision, 1);
  await assert.rejects(saveFacebookPost(db, { ...p, notes: 'Different' }), PlannerConflict);
  await assert.rejects(saveFacebookPost(db, { ...p, revision: 1 }), PlannerConflict);
  await assert.rejects(saveFacebookPost(db, { ...p, photoIds: ['b'.repeat(64)] }), PlannerConflict);
});
test('shared photos are normalized JPEGs with a small preview, stable identity and no input metadata', async () => {
  const original = await sharp({ create: { width: 2000, height: 1200, channels: 3, background: 'blue' } }).withMetadata().jpeg().toBuffer();
  const a = await prepareFacebookPhoto(original);
  assert.equal(a.id, (await prepareFacebookPhoto(original)).id);
  const full = await sharp(a.image).metadata();
  assert.equal(full.width, 1920);
  assert.equal(full.exif, undefined);
  assert.equal((await sharp(a.thumbnail).metadata()).width, 320);
  await assert.rejects(prepareFacebookPhoto(Buffer.from('invalid')));
});
test('only users with the planner grant can use its photos and draft APIs', () => {
  for (const path of ['/api/facebook-posts', '/api/facebook-posts/photos']) {
    for (const method of ['GET', 'POST']) assert.deepEqual(apiPagePermissions(path, method), ['page:/facebook-posts']);
  }
  const allowed = expandAssignedPermissions(['page:/facebook-posts']);
  assert.ok(allowed.includes('page:/help/facebook-posts'));
  assert.ok(!allowed.includes('page:/employees'));
  assert.ok(!expandAssignedPermissions(['FIELD']).includes('page:/facebook-posts'));
});

test('large owner grants with the planner round-trip the exact effective pages, including an explicit denial', async () => {
  const previous = process.env.PERMISSIONS_COOKIE_SECRET;
  process.env.PERMISSIONS_COOKIE_SECRET = 'test-planner-cookie';
  try {
    const email = 'owner@example.test';
    const grants = expandAssignedPermissions(['OWNER', 'billing-analytics', '!page:/analytics/monthly-hours']);
    const value = await createPermissionCookieValue(email, grants);
    const cached = (await verifyPermissionCookieValue(value, email)).permissions;
    assert.deepEqual(cached.filter(p => p.startsWith('page:')).sort(), grants.filter(p => p.startsWith('page:')).sort());
    assert.ok(cached.includes('page:/facebook-posts') && !cached.includes('page:/analytics/monthly-hours'));
    const small = await createPermissionCookieValue(email, ['page:/facebook-posts']);
    assert.deepEqual((await verifyPermissionCookieValue(small, email)).permissions, ['page:/facebook-posts']);
  } finally {
    if (previous === undefined) delete process.env.PERMISSIONS_COOKIE_SECRET;
    else process.env.PERMISSIONS_COOKIE_SECRET = previous;
  }
});
