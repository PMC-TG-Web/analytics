import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { validateCsrfRequest } from '../src/lib/csrfProtection.ts';
import { canQueueBanquetAction, parseBanquetAction, parseBanquetYear, VOTING_ACTIONS } from '../src/lib/banquetBucks.ts';

const compiled = ts.transpileModule(readFileSync('src/app/api/banquet-bucks/route.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

class BanquetActionError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

function setup({ actor = 'user@example.com', pages = ['page:/banquet-bucks'], fail = null } = {}) {
  const calls = { reads: 0, writes: [] };
  const mocks = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/lib/prisma': { prisma: {} },
    '@/lib/requestUser': { getRequestUserEmail: async () => actor },
    '@/lib/permissions': { hasDatabasePageAccess: async (_db, email, page) => { assert.equal(email, actor); return pages.includes(page); } },
    '@/lib/csrfProtection': { validateCsrfRequest },
    '@/lib/banquetBucks': { canQueueBanquetAction, parseBanquetAction, parseBanquetYear, VOTING_ACTIONS },
    '@/lib/banquetBucksStore': {
      BanquetActionError,
      loadBanquetState: async (_db, year) => { calls.reads++; if (fail) throw fail; return { year, participants: [] }; },
      applyBanquetAction: async (_db, year, action, email) => { calls.writes.push({ year, action, email }); if (fail) throw fail; return { message: 'Saved.', state: { year } }; },
    },
  };
  const compiledRoute = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(id => { assert.ok(id in mocks, id); return mocks[id]; }, compiledRoute, compiledRoute.exports);
  return { ...compiledRoute.exports, calls };
}

const get = (query = '') => ({ nextUrl: new URL(`https://example.com/api/banquet-bucks${query}`) });
const post = (body, origin = 'https://example.com') => new Request('https://example.com/api/banquet-bucks', {
  method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const vote = { year: 2026, action: { type: 'vote', participantId: 'p1', category: 'mvp', delta: 1 } };
const award = { year: 2026, action: { type: 'awardItem', participantId: 'p1', itemNumber: 1, price: 50 } };

test('offline requests are bound to the authenticated account, allowed actions and page permissions', async () => {
  const voter = setup({ pages: ['page:/banquet-bucks/voting'] });
  const data = await voter.GET(get('?year=2026'));
  const account = data.headers.get('X-Banquet-Account');
  assert.equal(account, 'user%40example.com');
  assert.equal(data.headers.get('X-Banquet-Access'), 'voting');
  const change = { id: crypto.randomUUID(), account, expectedUpdatedAt: '2026-12-22T10:00:00.000Z' };
  assert.equal((await voter.POST(post({ ...vote, change }))).status, 200);
  assert.equal((await voter.POST(post({ ...award, change }))).status, 403);
  assert.equal((await voter.POST(post({ ...vote, change: { ...change, account: 'other' } }))).status, 403);
  assert.equal((await voter.POST(post({ ...vote, change: { ...change, id: 'bad' } }))).status, 400);
  assert.equal((await voter.POST(post({ ...vote, action: { type: 'resetVotes' }, change }))).status, 400);
  assert.equal(voter.calls.writes.length, 1);
});

test('reads require sign-in and auction or voting page access before loading', async () => {
  for (const [options, status] of [[{ actor: null }, 401], [{ pages: [] }, 403]]) {
    const fixture = setup(options), response = await fixture.GET(get('?year=2026'));
    assert.equal(response.status, status); assert.equal(fixture.calls.reads, 0);
    assert.match(response.headers.get('Cache-Control'), /private, no-store/);
  }
  const voter = setup({ pages: ['page:/banquet-bucks/voting'] });
  assert.equal((await voter.GET(get('?year=2026'))).status, 200);
  assert.equal((await setup().GET(get('?year=1900'))).status, 400);
});

test('writes require same-origin, sign-in, access and a valid action', async () => {
  for (const [options, body, origin, status] of [
    [{}, award, 'https://other.example', 403],
    [{ actor: null }, award, undefined, 401],
    [{ pages: [] }, vote, undefined, 403],
    [{}, 'not json', undefined, 400],
    [{}, { year: 2026, action: { type: 'awardItem', participantId: 'p1', itemNumber: 1, price: -1 } }, undefined, 400],
    [{}, { year: 'soon', action: vote.action }, undefined, 400],
    [{}, 'x'.repeat(200_001), undefined, 413],
  ]) {
    const fixture = setup(options);
    assert.equal((await fixture.POST(post(body, origin))).status, status, JSON.stringify([options, origin, status]));
    assert.equal(fixture.calls.writes.length, 0);
  }
});

test('voting-only users can vote but cannot change bucks, items or transfer results', async () => {
  const voter = setup({ pages: ['page:/banquet-bucks/voting'] });
  assert.equal((await voter.POST(post(vote))).status, 200);
  for (const action of [award.action, { type: 'transferVotes' }, { type: 'resetEvent' }, { type: 'adjustBucks', participantId: 'p1', delta: 5 }]) {
    assert.equal((await voter.POST(post({ year: 2026, action }))).status, 403);
  }
  assert.deepEqual(voter.calls.writes, [{ year: 2026, action: vote.action, email: 'user@example.com' }]);
  const admin = setup();
  assert.equal((await admin.POST(post(award))).status, 200);
  const auctioneer = setup({ pages: ['page:/banquet-bucks/auction'] });
  assert.equal((await auctioneer.GET(get('?year=2025'))).status, 200);
  assert.equal((await auctioneer.POST(post(award))).status, 200);
});

test('resetting points and items requires auction access, a reviewed version and an online request', async () => {
  const reset = { year: 2026, action: { type: 'resetPointsAndItems', expectedUpdatedAt: '2026-12-22T12:00:00.000Z' } };
  const voter = setup({ pages: ['page:/banquet-bucks/voting'] });
  assert.equal((await voter.POST(post(reset))).status, 403);
  const admin = setup();
  assert.equal((await admin.POST(post({ year: 2026, action: { type: 'resetPointsAndItems' } }))).status, 400);
  assert.equal((await admin.POST(post({ ...reset, change: { id: crypto.randomUUID(), account: 'user%40example.com' } }))).status, 400);
  assert.equal((await admin.POST(post(reset))).status, 200);
  assert.deepEqual(admin.calls.writes, [{ ...reset, email: 'user@example.com' }]);
});

test('rule errors keep their message and status while database failures stay generic', async () => {
  const rule = await setup({ fail: new BanquetActionError('Item #1 was already awarded to Pat.') }).POST(post(award));
  assert.equal(rule.status, 409); assert.equal((await rule.json()).error, 'Item #1 was already awarded to Pat.');
  for (const response of [await setup({ fail: new Error('private database details') }).POST(post(award)), await setup({ fail: new Error('private database details') }).GET(get())]) {
    assert.equal(response.status, 503); assert.doesNotMatch(JSON.stringify(await response.json()), /private/);
  }
});
