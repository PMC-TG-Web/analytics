import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { readBanquetEmployeeFile } from '../src/lib/banquetEmployeeUpload.ts';
import { queueBanquetChange } from '../src/lib/banquetOffline.ts';
import {
  nextOpenItem, parseBanquetAction, parseBanquetYear, parseEmployeeFile, parseHireDate, rankVotingResults, banquetExportRows, newAuctionWinner,
} from '../src/lib/banquetBucks.ts';
import { resolvePermissionForPath } from '../src/lib/permissionRoutes.js';
import { apiPagePermissions } from '../src/lib/independentPagePermissions.js';
import { expandAssignedPermissions } from '../src/lib/permissions.ts';

test('employee file accepts the original CSV layout, a heading row, BOM, quotes and Name,Bucks lines', () => {
  const file = '\uFEFFEmployee Name,Hire Date,Years,Banquet Bucks\r\n"Pat Smith",03/15/2010,15.72,"1,250"\r\nLee  Jones\t2/1/2020\t5.8\t300\n\nSam Ray,40\nKim Lo  12\n';
  const { participants, errors } = parseEmployeeFile(file);
  assert.deepEqual(errors, []);
  assert.deepEqual(participants, [
    { name: 'Pat Smith', hireDate: '2010-03-15', yearsEmployed: 15.72, bucks: 1250 },
    { name: 'Lee Jones', hireDate: '2020-02-01', yearsEmployed: 5.8, bucks: 300 },
    { name: 'Sam Ray', hireDate: null, yearsEmployed: null, bucks: 40 },
    { name: 'Kim Lo', hireDate: null, yearsEmployed: null, bucks: 12 },
  ]);
});

test('employee file reports invalid lines and case-insensitive duplicate names without importing them', () => {
  const { participants, errors } = parseEmployeeFile('Pat Smith,10\nPAT  smith,20\nNo Bucks\nBad Bucks,-5\n,10');
  assert.deepEqual(participants.map(p => p.name), ['Pat Smith']);
  assert.equal(errors.length, 4);
  assert.match(errors[0], /^Line 2: PAT smith is listed more than once/);
  assert.match(errors[1], /^Line 3: needs at least a name and bucks/);
});

test('the banquet workbook uses named starting points even when games, formula totals and notes move', async () => {
  for (const bookType of ['xlsx', 'xls']) {
    const book = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([
      ['Available Banquet Bucks', 'Concrete Unscramble Challenge', 'Name', 'Banquet Beginning Points', 'Rebar Pieces Competition', 'Notes'],
      [135, 10, 'Example One', 100, 25, ''],
      [0, '', 'Example Two', 0, '', 'New employee'],
    ]);
    sheet.A2.f = 'B2+D2+E2';
    XLSX.utils.book_append_sheet(book, sheet, 'Banquet');
    const bytes = XLSX.write(book, { type: 'buffer', bookType });
    const result = await readBanquetEmployeeFile(new File([bytes], `roster.${bookType}`));
    assert.deepEqual(result.errors, []);
    assert.equal(result.bucksColumn, 'Banquet Beginning Points');
    assert.deepEqual(result.participants.map(p => [p.name, p.bucks]), [['Example One', 100], ['Example Two', 0]]);
    assert.ok(parseBanquetAction({ type: 'importParticipants', participants: result.participants }));
  }
});

test('CSV imports follow headers, accept whole-dollar currency and report missing or invalid values', () => {
  const csv = 'Employee Name,Extra,Banquet Bucks,Hire Date\nDemo,400,"$1,250.00",2/29/2024\nBad date,10,25,2/30/2024\nMissing bucks,200,,';
  const result = parseEmployeeFile(csv);
  assert.deepEqual(result.participants, [{ name: 'Demo', hireDate: '2024-02-29', yearsEmployed: null, bucks: 1250 }]);
  assert.equal(result.errors.length, 2);
  assert.equal(parseEmployeeFile('Employee Johnson,10').participants.length, 1);
  assert.match(parseEmployeeFile('Name,Game\nDemo,500').errors[0], /Banquet Beginning Points/);
});

test('banquet competitions can be awarded, undone and exported independently', () => {
  const games = { concreteUnscramble: { amount: 25, source: 'manual' }, rebarPieces: { amount: 50, source: 'manual' } };
  for (const game of Object.keys(games)) {
    for (const action of [{ type: 'awardGame', amount: games[game].amount }, { type: 'undoGame' }]) {
      const input = { ...action, participantId: 'test', game };
      assert.deepEqual(parseBanquetAction(input), input);
    }
  }
  const [row] = banquetExportRows([{ name: 'Example', games, items: [], yearsEmployed: null, bucks: 75 }]);
  assert.equal(row['Concrete Unscramble Challenge'], 25);
  assert.equal(row['Rebar Pieces Competition'], 50);
});

test('hire dates and years are validated strictly', () => {
  assert.equal(parseHireDate('2/29/2024'), '2024-02-29');
  assert.equal(parseHireDate('2024-2-3'), '2024-02-03');
  for (const bad of ['2/30/2024', '13/1/2020', '2020/01/01', '', 5]) assert.equal(parseHireDate(bad), null);
  const now = new Date('2026-12-02T12:00:00Z');
  assert.equal(parseBanquetYear('', now), 2026);
  assert.equal(parseBanquetYear('2025', now), 2025);
  for (const bad of ['1999', '2101', '20x5', 2025.5, {}]) assert.equal(parseBanquetYear(bad, now), null);
});

test('actions are rejected unless every field is well formed', () => {
  assert.deepEqual(parseBanquetAction({ type: 'awardItem', participantId: 'a-1', itemNumber: 3, price: 50 }), { type: 'awardItem', participantId: 'a-1', itemNumber: 3, price: 50 });
  assert.deepEqual(parseBanquetAction({ type: 'transferVotes', extra: 'ignored' }), { type: 'transferVotes' });
  for (const bad of [
    null, [], { type: 'unknown' },
    { type: 'awardItem', participantId: 'a-1', itemNumber: 0, price: 50 },
    { type: 'awardItem', participantId: 'a-1', itemNumber: 1, price: 1.5 },
    { type: 'awardItem', participantId: "a'; drop", itemNumber: 1, price: 5 },
    { type: 'awardGame', participantId: 'a', game: 'toolbox', amount: 10 },
    { type: 'vote', participantId: 'a', category: 'wordSearch', delta: 1 },
    { type: 'vote', participantId: 'a', category: 'mvp', delta: 2 },
    { type: 'adjustBucks', participantId: 'a', delta: 0 },
    { type: 'addParticipant', participant: { name: ' ', bucks: 5 } },
    { type: 'addParticipant', participant: { name: 'Pat', bucks: 5, hireDate: '2/30/2020' } },
    { type: 'importParticipants', participants: [] },
    { type: 'importParticipants', participants: [{ name: 'Pat', bucks: 1 }, { name: 'pat', bucks: 2 }] },
  ]) assert.equal(parseBanquetAction(bad), null, JSON.stringify(bad));
});

test('voting ranks the top five with shared places for ties and ignores zero votes', () => {
  const people = [['a', 'Ann', 9], ['b', 'Bob', 9], ['c', 'Cy', 7], ['d', 'Di', 5], ['e', 'Ed', 5], ['f', 'Flo', 5], ['g', 'Gus', 1], ['h', 'Hal', 0]]
    .map(([id, name, mvp]) => ({ id, name, votes: { mvp } }));
  const { mvp, safety } = rankVotingResults(people);
  assert.deepEqual(mvp.map(r => [r.name, r.rank, r.bucks]), [['Ann', 1, 125], ['Bob', 1, 125], ['Cy', 3, 75], ['Di', 4, 50], ['Ed', 4, 50], ['Flo', 4, 50]]);
  assert.deepEqual(safety, []);
});

test('the next item skips items already sold and the export lists items and games', () => {
  assert.equal(nextOpenItem(3, [4, 5, 7]), 6);
  assert.equal(nextOpenItem(0, []), 1);
  const [row] = banquetExportRows([{ id: 'a', name: 'Pat', hireDate: '2010-03-05', yearsEmployed: 15.7, bucks: 40, games: { mvp: { amount: 125, source: 'voting' } }, items: [{ itemNumber: 2, price: 60 }], votes: {} }]);
  assert.equal(row['Hire Date'], '3/5/2010'); assert.equal(row['Years Employed'], '15.70');
  assert.equal(row['Items Won'], '#2 (60)'); assert.equal(row.MVP, 125); assert.equal(row['Concrete Yardage'], '');
});

test('Banquet Bucks has independent page/API/help access, supporting pages and admin defaults', () => {
  for (const path of ['/banquet-bucks', '/banquet-bucks/auction', '/banquet-bucks/voting', '/help/banquet-bucks', '/api/banquet-bucks']) assert.equal(resolvePermissionForPath(path), 'banquet-bucks');
  assert.equal(resolvePermissionForPath('/api/banquet-bucks-unrelated'), null);
  assert.deepEqual(apiPagePermissions('/api/banquet-bucks'), ['page:/banquet-bucks', 'page:/banquet-bucks/auction', 'page:/banquet-bucks/voting']);
  const auction = expandAssignedPermissions(['page:/banquet-bucks']);
  assert.ok(auction.includes('page:/banquet-bucks/voting')); assert.ok(auction.includes('page:/help/banquet-bucks'));
  assert.ok(auction.includes('page:/banquet-bucks/auction'));
  assert.ok(!expandAssignedPermissions(['page:/banquet-bucks/voting']).includes('page:/banquet-bucks'));
  for (const role of ['OWNER', 'ADMIN']) assert.ok(expandAssignedPermissions([role]).includes('page:/banquet-bucks'));
  for (const role of ['MANAGER', 'FIELD', 'EMPLOYEE']) assert.ok(!expandAssignedPermissions([role]).includes('page:/banquet-bucks'));
});

const auctionState = (items = [], bucks = 300, year = 2025) => ({
  year, years: [year], nextAuctionItem: 1, updatedAt: null,
  participants: [{ id: 'pat', name: 'Pat Smith', hireDate: null, yearsEmployed: null, bucks, games: {}, votes: {}, items }],
});

test('offline auction edits check balances, restore returned items and avoid duplicate announcements on sync', () => {
  const original = { state: auctionState([{ itemNumber: 2, price: 25 }]), pending: [], syncedAt: 0 };
  const sale = { type: 'awardItem', participantId: 'pat', itemNumber: 1, price: 80 };
  const sold = queueBanquetChange(original, sale);
  assert.equal(original.state.participants[0].bucks, 300);
  assert.equal(sold.state.participants[0].bucks, 220);
  assert.equal(sold.state.nextAuctionItem, 3);
  assert.equal(newAuctionWinner(original.state, sold.state).itemNumber, 1);
  const confirmed = auctionState([{ itemNumber: 2, price: 25 }, { itemNumber: 1, price: 80, awardedAt: '2026-12-22T14:00:01Z' }], 220);
  assert.equal(newAuctionWinner(sold.state, confirmed), null);
  assert.throws(() => queueBanquetChange(sold, sale), /already sold/);
  assert.throws(() => queueBanquetChange(sold, { ...sale, itemNumber: 3, price: 221 }), /220 bucks/);
  const returned = queueBanquetChange(sold, { type: 'undoItem', itemNumber: 1 });
  assert.equal(returned.state.nextAuctionItem, 1);
  assert.equal(returned.state.participants[0].bucks, 300);
  const skipped = queueBanquetChange(returned, { type: 'skipItem', itemNumber: 1 });
  assert.equal(skipped.state.nextAuctionItem, 3);
  assert.equal(new Set(skipped.pending.map(entry => entry.id)).size, 3);
  assert.throws(() => queueBanquetChange(skipped, { type: 'resetEvent' }), /connection/);
  assert.throws(() => queueBanquetChange(skipped, { type: 'resetPointsAndItems', expectedUpdatedAt: '2026-12-22T12:00:00.000Z' }), /connection/);
});

test('offline games, votes and balance adjustments use the same per-person rules', () => {
  let copy = { state: auctionState(), pending: [], syncedAt: 0 };
  const apply = action => { copy = queueBanquetChange(copy, { participantId: 'pat', ...action }); };
  const win = { type: 'awardGame', game: 'rebarPieces', amount: 30 };
  apply(win);
  assert.equal(copy.state.participants[0].bucks, 330);
  assert.throws(() => apply(win), /already won/);
  apply({ type: 'undoGame', game: win.game });
  assert.equal(copy.state.participants[0].bucks, 300);
  apply({ type: 'adjustBucks', delta: -400 });
  assert.equal(copy.state.participants[0].bucks, 0);
  apply({ type: 'vote', category: 'safety', delta: 1 });
  assert.equal(copy.state.participants[0].votes.safety, 1);
  assert.equal(copy.pending.length, 4);
});

test('winner announcements use saved sale balances, never initial loads, balance adjustments, refunds or a different year', () => {
  const sold = auctionState([{ itemNumber: 1, price: 250, awardedAt: '2026-12-02T18:00:00.000Z' }], 50);
  assert.equal(newAuctionWinner(null, sold), null);
  assert.equal(newAuctionWinner(sold, sold), null);
  assert.equal(newAuctionWinner(sold, { ...sold, year: 2026 }), null);
  assert.equal(newAuctionWinner(sold, auctionState()), null);
  assert.equal(newAuctionWinner(sold, auctionState(sold.participants[0].items, 100)), null);
  const winner = newAuctionWinner(auctionState(), sold);
  assert.equal(winner.name, 'Pat Smith');
  assert.equal(winner.bucks, 50);
  assert.equal(winner.price, 250);
  assert.equal(winner.itemNumber, 1);
});

test('the most recently saved sale wins even for out-of-order item numbers and a re-awarded item', () => {
  const first = { itemNumber: 20, price: 50, awardedAt: '2026-12-02T18:00:00.000Z' };
  const latest = { itemNumber: 2, price: 25, awardedAt: '2026-12-02T18:00:01.000Z' };
  assert.equal(newAuctionWinner(auctionState(), auctionState([first, latest], 225)).itemNumber, 2);
  assert.equal(newAuctionWinner(auctionState([first]), auctionState([{ ...first, awardedAt: latest.awardedAt }])).itemNumber, 20);
});
