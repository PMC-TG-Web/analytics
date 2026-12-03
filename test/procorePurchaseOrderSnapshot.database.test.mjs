import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ACTIVE_PRODUCTIVITY_PO_SQL } from '../src/lib/procorePurchaseOrderSnapshot.ts';

test('Analytics filtering excludes retired POs while preserving current, restored and unrelated source identities', {
  skip: process.env.PO_SNAPSHOT_DATABASE_TEST !== '1',
}, async () => {
  const { PrismaClient } = await import('@prisma/client');
  const db = new PrismaClient({ log: [] });
  const rollback = new Error('Rollback isolated PO fixtures');
  try {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE "PurchaseOrderContract" (
        id text PRIMARY KEY, "procoreCompanyId" text, "procoreProjectId" text, "procoreId" text,
        "procoreDeletedAt" timestamptz, "updatedAt" timestamptz
      )`);
      const [table] = await tx.$queryRawUnsafe(`SELECT relnamespace = pg_my_temp_schema() AS isolated
        FROM pg_class WHERE oid = '"PurchaseOrderContract"'::regclass`);
      assert.equal(table.isolated, true, 'PO writes must target temporary fixtures only');
      await tx.$executeRawUnsafe(`INSERT INTO "PurchaseOrderContract" VALUES
        ('old','c','p','old-po','2026-02-01','2026-01-01'),
        ('replacement','c','p','new-po',NULL,'2026-01-01'),
        ('unrelated-project','c','other','old-po',NULL,'2026-01-01'),
        ('unrelated-company','other','p','old-po',NULL,'2026-01-01'),
        ('concurrent','c','p','newer-po',NULL,'2026-03-01')`);
      const active = await tx.$queryRawUnsafe(`SELECT v.contract_id, v.company_id, v.project_id FROM (
        VALUES ('c','p','old-po'), ('c','p','new-po'), ('c','other','old-po'), ('other','p','old-po'), ('c','p','newer-po')
      ) v(company_id,project_id,contract_id) WHERE ${ACTIVE_PRODUCTIVITY_PO_SQL}`);
      assert.equal(active.length, 4);
      assert.ok(!active.some(row => row.company_id === 'c' && row.project_id === 'p' && row.contract_id === 'old-po'));
      // Raw SQL resolves to the verified temporary table; Prisma model CRUD
      // explicitly qualifies public and must never be used for these fixtures.
      await tx.$executeRawUnsafe(`UPDATE "PurchaseOrderContract" SET "procoreDeletedAt" = NULL WHERE id = 'old'`);
      const restored = await tx.$queryRawUnsafe(`SELECT 1 FROM (VALUES ('c','p','old-po')) v(company_id,project_id,contract_id) WHERE ${ACTIVE_PRODUCTIVITY_PO_SQL}`);
      assert.equal(restored.length, 1, 'a restored PO can become visible again');
      throw rollback;
    }, { timeout: 30000 });
  } catch (error) { if (error !== rollback) throw error; }
  finally { await db.$disconnect(); }
});

test('the current SOV replaces all lines atomically, with scoped fallback and historical logs', {
  skip: process.env.PO_SNAPSHOT_DATABASE_TEST !== '1',
}, async () => {
  const { Client } = (await import('pg')).default;
  const { createJiti } = await import('jiti');
  const loader = createJiti(import.meta.url, { alias: { '@': path.resolve('src') } });
  const { publishPurchaseOrderLineSnapshot } = await loader.import(path.resolve('src/lib/procorePurchaseOrderLineItemDetails.ts'));
  const db = new Client({ connectionString: process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL search_path = pg_temp, pg_catalog');
    for (const table of ['PurchaseOrderLineItemContractDetail', 'ProductivityLog', 'analytics_po_line_aliases', 'analytics_commitment_headers_v']) {
      await db.query(`CREATE TEMP TABLE "${table}" AS TABLE public."${table}" WITH NO DATA`);
    }
    const migration = readFileSync('prisma/migrations/20261203140000_current_po_line_snapshots/migration.sql', 'utf8');
    await db.query(migration.replaceAll('public.', 'pg_temp.'));
    const { rows: [scope] } = await db.query("SELECT relnamespace = pg_my_temp_schema() AS isolated FROM pg_class WHERE oid='procore_po_line_snapshots'::regclass");
    assert.equal(scope.isolated, true);
    await db.query(`INSERT INTO "PurchaseOrderLineItemContractDetail"
      ("procoreCompanyId","procoreProjectId","procorePurchaseOrderContractId","procoreId",quantity)
      VALUES ('c','p','po','old',900), ('c','p','other-po','keep',2), ('other','p','po','old',6)`);
    await db.query(`INSERT INTO "ProductivityLog" ("procoreCompanyId","procoreProjectId","lineItemId","quantityUsed")
      VALUES ('c','p','old',20), ('c','p','new',3)`);
    const read = async () => (await db.query(`SELECT line_item_id, description, uom, expected_quantity::int, used_quantity::int
      FROM analytics_po_line_productivity_v WHERE company_id='c' AND project_id='p' AND contract_id='po' ORDER BY position`)).rows;
    const writer = { $executeRawUnsafe: (sql, ...args) => db.query(sql, args) };
    const publish = (date, rows) => publishPurchaseOrderLineSnapshot(writer, 'c', 'p', 'po', new Date(date), rows);
    assert.equal((await read())[0].line_item_id, 'old');
    const current = { id: 'new', description: 'CO rebar', uom: 'ea', quantity: '73', position: 1 };
    await publish('2026-02-02', [current]);
    await publish('2026-02-01', [{ id: 'old', quantity: 99 }]);
    assert.deepEqual(await read(), [{ line_item_id: 'new', description: 'CO rebar', uom: 'ea', expected_quantity: 73, used_quantity: 3 }]);
    await publish('2026-02-03', []);
    assert.deepEqual(await read(), []);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM analytics_current_po_lines_v')).rows[0].n, 2);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM "ProductivityLog"')).rows[0].n, 2);
    await publish('2026-02-04', [{ id: 'old', quantity: 12, uom: 'lf', description: 'Restored line' }]);
    assert.equal((await read())[0].used_quantity, 20);
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
