import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as snapshot from '../src/lib/procorePurchaseOrderSnapshot.ts';
import { orderRosterChunk } from '../src/lib/procoreChangeOrderSnapshot.ts';

test('PO snapshots retain distinct source IDs even when the replacement reuses a number', async () => {
  const pages = [[{ id: 'new-1', number: 'PO-001' }, { id: 'new-2', number: 'PO-001' }], [{ id: 'other' }]];
  const records = await snapshot.fetchCompletePurchaseOrderSnapshot(async page => ({ data: pages[page - 1] }), 2);
  assert.deepEqual(records.map(row => row.id), ['new-1', 'new-2', 'other']);
  assert.deepEqual(await snapshot.fetchCompletePurchaseOrderSnapshot(async () => [], 100), []);
});

test('failed, malformed, repeating and truncated PO rosters cannot retire saved POs', async () => {
  for (const fetchPage of [
    async () => ({ error: 'unavailable' }), async () => [{ number: 'PO-001' }],
    async () => [{ id: 'same' }], async page => [{ id: String(page) }],
    async page => { if (page > 1) throw new Error('page failed'); return [{ id: 'first' }]; },
  ]) await assert.rejects(snapshot.fetchCompletePurchaseOrderSnapshot(fetchPage, 1, 2));
});

const compiled = ts.transpileModule(readFileSync('src/app/api/procore/sync/purchase-order-line-item-details/route.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function setup({ roster = [{ id: 'current-po' }], detailError, detailPage, skipped = 0, persist = true, connection = 'analytics-sync' } = {}) {
  const retired = [], saved = [], endpoints = [];
  let refreshes = 0;
  const mocks = {
    '@/lib/procoreSyncStream': { streamSyncResponse: run => run() },
    '@/lib/procore': {
      hasValidProcoreSyncSecret: () => true,
      withProcoreLiveApiBypassForSyncSecret: (_request, run) => run(),
      getClientCredentialsToken: async () => 'fixture-token', procoreConfig: { companyId: 'company' },
      makeRequest: async endpoint => {
        if (endpoint.includes('/purchase_order_contracts?')) {
          if (roster instanceof Error) throw roster;
          return roster;
        }
        endpoints.push(endpoint);
        if (detailError) throw detailError;
        const page = Number(new URL(endpoint, 'https://fixture.test').searchParams.get('page'));
        if (detailPage) return detailPage(page, endpoint);
        return page === 1 ? [{ id: 'current-line' }] : [];
      },
    },
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'next/headers': { cookies: () => { throw new Error('Worker must not read cookies'); } },
    '@/lib/procoreConnection': { currentProcoreConnection: () => connection },
    '@/lib/prisma': { prisma: { $queryRaw: async () => [{ started_at: new Date() }],
      purchaseOrderContract: { updateMany: async options => { retired.push(options); return { count: 5 }; } } } },
    '@/lib/procorePurchaseOrderLineItemDetails': { persistPurchaseOrderLineItemDetails: async (...args) => {
      saved.push(args); return { saved: 1, skipped, projectCreated: false };
    } },
    '@/lib/commitmentsAggMv': { refreshCommitmentsAggMaterializedView: async () => { refreshes++; } },
    '@/lib/procoreSyncRequestCookies': { readProcoreSyncCookieValues: async () => ({}) },
    '@/lib/procorePurchaseOrderSnapshot': snapshot,
    '@/lib/procoreChangeOrderSnapshot': { orderRosterChunk },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(id => { assert.ok(id in mocks, id); return mocks[id]; }, module, module.exports);
  return {
    retired, saved, endpoints, refreshes: () => refreshes,
    run: async (chunk = {}) => {
      const response = await module.exports.POST(new Request('http://localhost/api/procore/sync/purchase-order-line-item-details', {
        method: 'POST', body: JSON.stringify({ companyId: 'company', projectIds: ['project'], persist, persistUnpackedFields: false, ...chunk }),
      }));
      return response.json();
    },
  };
}

test('successful project sync retires only missing POs in that company and project after persistence', async () => {
  const route = setup();
  const result = await route.run();
  assert.equal(route.saved.length, 1);
  assert.equal(result.retiredPurchaseOrderContracts, 5);
  assert.equal(route.retired.length, 1);
  const { where, data } = route.retired[0];
  assert.equal(where.procoreCompanyId, 'company');
  assert.equal(where.procoreProjectId, 'project');
  assert.deepEqual(where.procoreId, { not: null, notIn: ['current-po'] });
  assert.equal(where.procoreDeletedAt, null);
  assert.equal(where.updatedAt.lte, data.procoreDeletedAt);
  assert.ok(data.procoreDeletedAt instanceof Date);
});

test('a successful empty roster retires removed POs and refreshes summaries', async () => {
  const route = setup({ roster: [] });
  const result = await route.run();
  assert.equal(result.retiredPurchaseOrderContracts, 5);
  assert.deepEqual(route.retired[0].where.procoreId.notIn, []);
  assert.equal(route.saved.length, 0);
  assert.equal(route.refreshes(), 1);
});

test('purchase order continuations publish four orders and retire from the entire final roster', async () => {
  const roster = ['1', '2', '3', '4', '5'].map(id => ({ id }));
  const route = setup({ roster });
  const first = await route.run({ chunkPurchaseOrders: true });
  assert.equal(route.saved.length, 4);
  assert.equal(route.retired.length, 0);
  const second = await route.run({ chunkPurchaseOrders: true, purchaseOrderCursor: first.nextPurchaseOrderCursor });
  assert.equal(second.nextPurchaseOrderCursor, null);
  assert.equal(route.saved.length, 5);
  assert.deepEqual(route.retired[0].where.procoreId.notIn, roster.map(row => row.id));
});

test('the service publishes line snapshots only after the pinned detail resource returns an empty page', async () => {
  const route = setup({ detailPage: page => page < 3 ? { data: [{ id: 'line-' + page }] } : [] });
  await route.run();
  assert.equal(route.saved[0][1].length, 2);
  assert.ok(route.saved[0][2].snapshotStartedAt instanceof Date);
  assert.equal(route.endpoints.length, 3);
  const empty = setup({ detailPage: () => [] });
  await empty.run();
  assert.deepEqual(empty.saved[0][1], []);
  assert.ok(empty.saved[0][2].snapshotStartedAt instanceof Date);
  for (const connection of ['shared', 'billing-sync']) {
    const other = setup({ connection });
    await other.run();
    assert.equal(other.saved[0][2].snapshotStartedAt, undefined);
    assert.deepEqual(other.retired, []);
  }
});

test('partial, malformed and duplicate detail pages cannot publish or retire lines', async () => {
  for (const detailPage of [
    () => ({ unexpected: [] }), () => [{ id: {} }], () => [{ id: 'repeated' }],
    page => { if (page === 1) return [{ id: 'a' }]; throw Object.assign(new Error('unavailable'), { status: 404 }); },
  ]) {
    const route = setup({ detailPage });
    const result = await route.run();
    assert.ok(result.errors.length);
    assert.deepEqual(route.saved, []);
    assert.deepEqual(route.retired, []);
    assert.ok(route.endpoints.length <= 2);
  }
});

test('preview, unavailable endpoints, malformed rosters, failed details and skipped saves never retire POs', async () => {
  const unavailable = Object.assign(new Error('Unavailable'), { status: 404 });
  for (const options of [
    { persist: false }, { roster: unavailable }, { roster: { error: 'invalid response' } },
    { roster: [{ id: 'a' }, { id: 'a' }] }, { detailError: unavailable },
    { detailError: new Error('Failed details') }, { skipped: 1 },
  ]) {
    const route = setup(options);
    await route.run();
    assert.deepEqual(route.retired, [], JSON.stringify(options));
  }
});

test('snapshot retirement requires explicit valid company and project scope', async () => {
  const db = { purchaseOrderContract: { updateMany: () => { throw new Error('must not write'); } } };
  for (const overrides of [{ companyId: '' }, { projectId: '' }, { startedAt: new Date('invalid') }, { contracts: [{ id: '' }] }]) {
    await assert.rejects(snapshot.retireMissingPurchaseOrders(db, {
      companyId: 'company', projectId: 'project', contracts: [], startedAt: new Date(), ...overrides,
    }), /snapshot/);
  }
});
