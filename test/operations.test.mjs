import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
import { operationsJobDays, operationsPeriod, operationsRecords, operationsSoldValue } from '../src/lib/operations.ts';
import { summarizeOperations } from '../src/lib/operationsSummary.ts';
import { apiPagePermissions, resolvePermissionForPath } from '../src/lib/permissionRoutes.js';
import { expandAssignedPermissions } from '../src/lib/permissions.ts';
const { operationsPricing } = createJiti(import.meta.url)('../src/lib/operationsPricing.ts');

const job = { projectId: '42', projectNumber: '100', projectName: 'Job', sold: 100000, changes: 0, basis: 'Bid / estimate' };
const concrete = { projectId: '42', holderId: 'h', lineItemId: 'c', expectedQuantity: 100, usedQuantity: 20, description: '4000 PSI Concrete', costType: 'Materials', costCode: '03-300-20-20', uom: 'CY' };
const steel = { ...concrete, lineItemId: 's', usedQuantity: 40, costCode: '03-200-10-20', uom: 'ea', description: "#4 Rebar - 20' Pc" };
const log = { ...concrete, companyId: '1', id: 'row1', sourceId: 's1', date: '2026-11-03', source: 'Daily log', status: 'approved', metadataMatches: 1, quantity: 10, updatedAt: '2026-11-04' };
const crew = { ...log, costType: 'Labor', uom: 'hours', description: 'Labor', costCode: '03-300-20-10', lineItemId: 'labor', id: 'row2', sourceId: 's2' };
const card = { ...crew, source: 'Timecard', worker: 'Private name', status: null, id: 'card1', sourceId: 't1' };
const price = (_, group) => ({ rate: group === 'Labor' ? 50 : 150, source: 'Catalog' });

test('concrete and rebar earn from opening progress only, prep reduces period GP and extra hours do not earn', () => {
  const rows = operationsJobDays(job, [concrete, steel], [log, { ...crew, quantity: 40 }, { ...crew, date: '2026-11-02' }], price);
  const [prep, pour] = rows;
  assert.equal(prep.revenue, 0);
  assert.equal(summarizeOperations([prep]).profit, -500);
  assert.equal(summarizeOperations([prep]).margin, null);
  assert.equal(pour.revenue, 5000);
  assert.equal(pour.cost, 3500);
  assert.equal(summarizeOperations([pour]).margin, .3);
  assert.equal(summarizeOperations(rows).margin, .2);
  assert.equal(concrete.usedQuantity, 20);
  const next = operationsJobDays(job, [concrete, steel], [{ ...log, ...steel, quantity: 20 }], price);
  assert.equal(next[0].revenue, 10000);
});

test('a single planned material gets full weight, stays capped, and accessories cannot earn', () => {
  const accessory = { ...steel, description: 'Rebar chairs' };
  const rows = operationsJobDays(job, [concrete, accessory], [
    { ...log, ...accessory, date: '2026-11-02' }, { ...log, quantity: 130 }, { ...log, date: '2026-11-04' },
  ], price);
  assert.deepEqual(rows.map(d => d.revenue), [0, 80000, 0]);
  assert.equal(rows[2].cost, 1500);
  assert.match(rows[2].notes.join(' '), /100%/);
  assert.equal(operationsJobDays(job, [], [card], price)[0].revenue, null);
  assert.equal(operationsJobDays(job, [concrete], [{ ...log, holderId: 'different' }], price)[0].revenue, 0);
});

test('only unique employee timecards take individual rates. Project totals omit employee data and duplicate hours', () => {
  const rateFor = operationsPricing({ catalog: [{ type: 'LABOR', uom: 'hr', costCode: crew.costCode, laborRate: '50', itemId: '1' }],
    employeeRates: new Map([[card.id, 38]]), records: [card, crew], details: [], mappings: [], budgets: [] });
  const [day] = operationsJobDays(job, [concrete], [card, crew], rateFor);
  assert.equal(day.cost, 380);
  assert.equal(day.hours, 10);
  assert.equal(day.employeeHours, 10);
  assert.equal(day.cardHours, 10);
  assert.equal(day.issues.length, 0);
  assert.doesNotMatch(JSON.stringify(day), /Private name|card1|hourlyRate|unitCost/);
  const [logs] = operationsJobDays(job, [concrete], [crew], rateFor);
  assert.equal(logs.cost, 500);
  assert.equal(logs.cardHours, 0);
  assert.equal(summarizeOperations([day, logs]).cardHours, 10);
  const [conflict] = operationsJobDays(job, [concrete], [card, { ...crew, quantity: 9 }], rateFor);
  assert.match(conflict.issues.join(), /overlapping hours/);
  assert.equal(summarizeOperations([conflict]).cost, null);
});

test('material cost uses compatible catalog, PO then unique project budget. Unpriced days stay out of both totals', () => {
  const detail = { projectId: '42', lineItemId: 'c', holderId: 'h', unitCost: 135, wbsCode: concrete.costCode + '.M' };
  const budget = { projectId: '42', code: detail.wbsCode, unit: 'cy', rate: 125 };
  const params = { catalog: [], employeeRates: new Map(), records: [log], details: [detail], mappings: [], budgets: [budget] };
  const cost = options => operationsJobDays(job, [concrete], [log], operationsPricing({ ...params, ...options }))[0];
  const item = { itemId: '1', costCode: log.costCode, uom: 'cy', type: 'CUSTOM', name: log.description, unitCost: '150' };
  assert.equal(cost({ catalog: [item] }).cost, 1500);
  assert.equal(cost({ catalog: [{ ...item, uom: 'sf' }] }).cost, 1350);
  const details = [{ ...detail, unitCost: 0 }];
  assert.equal(cost({ details }).cost, 1250);
  const incomplete = cost({ details, budgets: [budget, { ...budget, rate: 300 }] });
  assert.equal(summarizeOperations([incomplete]).margin, null);
  const t = summarizeOperations([incomplete, cost({})]);
  assert.equal(t.revenue, 10000);
  assert.equal(t.cost, 1350);
  assert.equal(t.excluded, 1);
});

test('sold amount uses one explicit project link, original contract before estimate and signed approved changes once', () => {
  const e = { procoreProjectId: '42', sales: 90000, approvedChangeOrderAmount: -500 };
  assert.equal(operationsSoldValue('42', [e], new Map([['42', 100000]])).sold, 99500);
  assert.equal(operationsSoldValue('42', [e], new Map()).sold, 89500);
  assert.equal(operationsSoldValue('42', [e, e], new Map()).sold, null);
  assert.equal(operationsSoldValue('43', [e], new Map()).sold, null);
});

test('date bounds, latest revision, company, voided, tracking, delivery and billing exclusions', () => {
  const range = ['2026-11-01', '2026-12-01'];
  assert.doesNotThrow(() => operationsPeriod(...range));
  for (const dates of [['', ''], ['2026-02-29', '2026-03-01'], [...range].reverse(), ['2026-10-31', '2026-12-01']]) {
    assert.throws(() => operationsPeriod(...dates));
  }
  for (const edit of [{ deletedAt: '2026-11-04' }, { date: '2026-10-31' }, { status: 'voided' }, { quantity: 0 },
    { holderTitle: 'Billing file' }, { costCode: '01-300-10-90', description: 'Production Qty - Wall', uom: 'sf' }]) {
    assert.deepEqual(operationsRecords('1', [log, { ...log, updatedAt: '2026-11-05', ...edit }], ...range), []);
  }
  assert.deepEqual(operationsRecords('1', [{ ...log, companyId: '2' }], ...range), []);
});

test('Operations has an independent permission, including its Help guide, separate from the existing OPERATIONS group', () => {
  for (const path of ['/operations', '/help/operations', '/api/operations']) assert.equal(resolvePermissionForPath(path), 'concrete-operations');
  assert.deepEqual(apiPagePermissions('/api/operations'), ['page:/operations']);
  assert.equal(resolvePermissionForPath('/api/operations-extra'), null);
  const granted = expandAssignedPermissions(['page:/operations']);
  assert.ok(granted.includes('page:/help/operations'));
  assert.ok(!granted.includes('page:/employees'));
  for (const role of ['OPERATIONS', 'analytics', 'kpi']) assert.ok(!expandAssignedPermissions([role]).includes('page:/operations'));
  for (const role of ['ADMIN', 'OWNER']) {
    assert.ok(expandAssignedPermissions([role]).includes('page:/operations'));
    assert.ok(!expandAssignedPermissions([role, '!page:/operations']).includes('page:/operations'));
  }
});
