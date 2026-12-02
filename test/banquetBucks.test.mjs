import test from 'node:test';
import assert from 'node:assert/strict';
import {
  nextOpenItem, parseBanquetAction, parseBanquetYear, parseEmployeeFile, parseHireDate, rankVotingResults, banquetExportRows,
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

test('Banquet Bucks has independent page/API/help access, a voting supporting page and admin defaults', () => {
  for (const path of ['/banquet-bucks', '/banquet-bucks/voting', '/help/banquet-bucks', '/api/banquet-bucks']) assert.equal(resolvePermissionForPath(path), 'banquet-bucks');
  assert.equal(resolvePermissionForPath('/api/banquet-bucks-unrelated'), null);
  assert.deepEqual(apiPagePermissions('/api/banquet-bucks'), ['page:/banquet-bucks', 'page:/banquet-bucks/voting']);
  const auction = expandAssignedPermissions(['page:/banquet-bucks']);
  assert.ok(auction.includes('page:/banquet-bucks/voting')); assert.ok(auction.includes('page:/help/banquet-bucks'));
  assert.ok(!expandAssignedPermissions(['page:/banquet-bucks/voting']).includes('page:/banquet-bucks'));
  for (const role of ['OWNER', 'ADMIN']) assert.ok(expandAssignedPermissions([role]).includes('page:/banquet-bucks'));
  for (const role of ['MANAGER', 'FIELD', 'EMPLOYEE']) assert.ok(!expandAssignedPermissions([role]).includes('page:/banquet-bucks'));
});
