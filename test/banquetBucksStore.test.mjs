// Runs the Banquet Bucks store against a disposable PostgreSQL database that already has the schema.
// Opt in with BANQUET_BUCKS_TEST_DATABASE_URL; every run deletes all Banquet Bucks rows for year 2099.
import test from 'node:test';
import assert from 'node:assert/strict';

const url = process.env.BANQUET_BUCKS_TEST_DATABASE_URL;
const YEAR = 2099;

test('saved auction state includes sale timestamps for cross-screen winner announcements', async () => {
  const { loadBanquetState } = await import('../src/lib/banquetBucksStore.ts');
  const awardedAt = new Date('2026-12-02T18:00:00.000Z');
  const state = await loadBanquetState({
    banquetBucksEvent: {
      findUnique: async () => ({ nextAuctionItem: 3, updatedAt: awardedAt }),
      findMany: async () => [{ year: 2025 }],
    },
    banquetBucksParticipant: {
      findMany: async () => [{
        id: 'pat', name: 'Pat', hireDate: null, yearsEmployed: null, bucks: 50,
        gameAwards: [], votes: [], auctionAwards: [{ itemNumber: 2, price: 250, awardedAt }],
      }],
    },
  }, 2025);
  assert.deepEqual(state.participants[0].items, [{ itemNumber: 2, price: 250, awardedAt: awardedAt.toISOString() }]);
  assert.equal(state.participants[0].bucks, 50);
});

test('Banquet Bucks store keeps balances, items, games and votes consistent in PostgreSQL', { skip: !url && 'set BANQUET_BUCKS_TEST_DATABASE_URL' }, async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { applyBanquetAction, BanquetActionError, loadBanquetState } = await import('../src/lib/banquetBucksStore.ts');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const run = action => applyBanquetAction(db, YEAR, action, 'tester@example.com');
  const rejects = (action, pattern) => assert.rejects(run(action), error => error instanceof BanquetActionError && pattern.test(error.message));
  const person = (state, name) => state.participants.find(participant => participant.name === name);
  try {
    await db.banquetBucksEvent.deleteMany({ where: { year: YEAR } });
    let { state } = await run({ type: 'importParticipants', participants: [
      { name: 'Ann', hireDate: '2010-03-15', yearsEmployed: 15.7, bucks: 300 },
      { name: 'Bob', hireDate: null, yearsEmployed: null, bucks: 100 },
      { name: 'Cy', hireDate: null, yearsEmployed: null, bucks: 50 },
    ] });
    const [ann, bob, cy] = ['Ann', 'Bob', 'Cy'].map(name => person(state, name).id);
    assert.equal(person(state, 'Ann').hireDate, '2010-03-15');
    await rejects({ type: 'addParticipant', participant: { name: ' ann ', hireDate: null, yearsEmployed: null, bucks: 1 } }, /already on the list/);

    // Concurrent bids on one item: exactly one wins, and only that buyer pays.
    const bids = await Promise.allSettled([ann, bob].map(participantId => run({ type: 'awardItem', participantId, itemNumber: 1, price: 40 })));
    assert.equal(bids.filter(bid => bid.status === 'fulfilled').length, 1);
    state = await loadBanquetState(db, YEAR);
    assert.equal(state.participants.reduce((sum, p) => sum + p.bucks, 0), 410);
    assert.equal(state.nextAuctionItem, 2);

    await rejects({ type: 'awardItem', participantId: cy, itemNumber: 2, price: 51 }, /not enough/);
    await run({ type: 'awardItem', participantId: cy, itemNumber: 3, price: 10 });
    ({ state } = await run({ type: 'skipItem', itemNumber: 2 }));
    assert.equal(state.nextAuctionItem, 4, 'skipping moves past items already sold out of order');
    await rejects({ type: 'skipItem', itemNumber: 2 }, /no longer the current item/);
    ({ state } = await run({ type: 'undoItem', itemNumber: 3 }));
    assert.equal(person(state, 'Cy').bucks, 50); assert.deepEqual(person(state, 'Cy').items, []);
    assert.equal(state.nextAuctionItem, 3);
    await rejects({ type: 'undoItem', itemNumber: 3 }, /not awarded/);
    assert.equal(person(await loadBanquetState(db, YEAR), 'Cy').bucks, 50, 'a repeated undo cannot refund twice');
    await run({ type: 'awardItem', participantId: ann, itemNumber: 3, price: 20 });
    await run({ type: 'awardItem', participantId: bob, itemNumber: 4, price: 10 });
    await run({ type: 'undoItem', itemNumber: 3 });
    assert.equal((await loadBanquetState(db, YEAR)).nextAuctionItem, 3, 'the returned number persists across reads');
    ({ state } = await run({ type: 'awardItem', participantId: cy, itemNumber: 3, price: 10 }));
    assert.equal(state.nextAuctionItem, 5, 'reselling skips the later item that is still sold');

    const change = { id: crypto.randomUUID(), account: 'tester%40example.com', expectedUpdatedAt: state.updatedAt };
    const adjust = { type: 'adjustBucks', participantId: ann, delta: 5 };
    const send = action => applyBanquetAction(db, YEAR, action, 'tester@example.com', change);
    const [first, retry] = await Promise.all([send(adjust), send(adjust)]);
    assert.equal(first.appliedAt, retry.appliedAt);
    assert.equal(person(retry.state, 'Ann').bucks, person(state, 'Ann').bucks + 5, 'retry applies the adjustment exactly once');
    await assert.rejects(send({ ...adjust, delta: 10 }), /already in use/);
    await assert.rejects(applyBanquetAction(db, YEAR, adjust, 'tester@example.com', { ...change, id: crypto.randomUUID() }), /Another device/);
    const replay = await send(adjust);
    assert.equal(replay.state.updatedAt, first.state.updatedAt, 'conflicts and lost acknowledgements preserve the event version');

    await run({ type: 'awardGame', participantId: cy, game: 'yardage', amount: 25 });
    await rejects({ type: 'awardGame', participantId: cy, game: 'yardage', amount: 25 }, /already won/);
    ({ state } = await run({ type: 'adjustBucks', participantId: cy, delta: -1000 }));
    assert.equal(person(state, 'Cy').bucks, 0);

    // Voting transfer is idempotent and corrections replace the earlier payout.
    for (const [participantId, times] of [[ann, 2], [bob, 1]]) {
      for (let i = 0; i < times; i++) await run({ type: 'vote', participantId, category: 'mvp', delta: 1 });
    }
    await run({ type: 'vote', participantId: cy, category: 'mvp', delta: -1 });
    const before = Object.fromEntries((await loadBanquetState(db, YEAR)).participants.map(p => [p.name, p.bucks]));
    await run({ type: 'transferVotes' });
    ({ state } = await run({ type: 'transferVotes' }));
    assert.equal(person(state, 'Ann').bucks, before.Ann + 125);
    assert.equal(person(state, 'Bob').bucks, before.Bob + 100);
    assert.deepEqual(person(state, 'Ann').games.mvp, { amount: 125, source: 'voting' });
    assert.equal(person(state, 'Cy').votes.mvp, undefined, 'votes never go below zero');
    await run({ type: 'vote', participantId: bob, category: 'mvp', delta: 1 });
    await run({ type: 'vote', participantId: bob, category: 'mvp', delta: 1 });
    ({ state } = await run({ type: 'transferVotes' }));
    assert.equal(person(state, 'Bob').bucks, before.Bob + 125);
    assert.equal(person(state, 'Ann').bucks, before.Ann + 100);

    const stale = { type: 'resetPointsAndItems', expectedUpdatedAt: state.updatedAt };
    await run({ type: 'addParticipant', participant: { name: 'Dee', hireDate: null, yearsEmployed: null, bucks: 75 } });
    ({ state } = await run({ type: 'awardItem', participantId: bob, itemNumber: 5, price: 10 }));
    await rejects(stale, /banquet changed/);
    assert.deepEqual(await loadBanquetState(db, YEAR), state, 'a stale confirmation cannot clear a later sale');
    const startingPoints = { Ann: 300, Bob: 100, Cy: 50, Dee: 75 };
    const expected = state.participants.map(p => ({ ...p, bucks: startingPoints[p.name], items: [], games: {} }));
    ({ state } = await run({ type: 'resetPointsAndItems', expectedUpdatedAt: state.updatedAt }));
    assert.deepEqual(state.participants, expected, 'restore starting points including adjustments, retaining IDs, hire dates and votes');
    assert.equal(state.nextAuctionItem, 1);
    assert.deepEqual((await send(adjust)).state, state, 'retrying an old receipt must not reapply a cleared adjustment');
    assert.deepEqual(await loadBanquetState(db, YEAR), state);
    ({ state } = await run({ type: 'awardItem', participantId: ann, itemNumber: 1, price: 100 }));
    assert.equal(person(state, 'Ann').bucks, 200);
    assert.equal(state.nextAuctionItem, 2);
    ({ state } = await run({ type: 'transferVotes' }));
    assert.equal(person(state, 'Ann').bucks, 300, 'votes can be paid again after reset');
    ({ state } = await run({ type: 'resetPointsAndItems', expectedUpdatedAt: state.updatedAt }));
    assert.deepEqual(state.participants, expected, 'each reset uses the same starting balances');

    ({ state } = await run({ type: 'resetEvent' }));
    assert.deepEqual(state.participants, []); assert.equal(state.nextAuctionItem, 1);
  } finally {
    await db.banquetBucksEvent.deleteMany({ where: { year: YEAR } }).catch(() => {});
    await db.$disconnect();
  }
});
