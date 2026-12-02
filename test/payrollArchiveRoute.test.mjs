import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { canAccessPayroll } from '../src/lib/payrollAccess.ts';
import * as archive from '../src/lib/payrollArchive.ts';
import { validateCsrfRequest } from '../src/lib/csrfProtection.ts';

const source = ts.transpileModule(readFileSync('src/app/api/accounting/pay-stubs/route.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const fixture = {
  employees: [{ id: 'one', name: 'Alex Sample', ssn: '123-45-6789' }],
  paychecks: [{ id: 'c1', employeeId: 'one', payDate: '2026-01-09', lines: [{ section: 'earnings', item: 'Wages', amount: 100 }] }],
};
const key = randomBytes(32).toString('base64');

function setup({ actor = 'todd@pmcdecor.com', allowed = true, configured = true, fail = false } = {}) {
  let ciphertext = null;
  let reads = 0;
  let writes = 0;
  const mocks = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/lib/requestUser': { getRequestUserEmail: async () => actor },
    '@/lib/permissions': { hasDatabasePageAccess: async (_db, _actor, page) => { assert.equal(page, 'page:/accounting/pay-stubs'); return allowed; } },
    '@/lib/payrollAccess': { canAccessPayroll },
    '@/lib/payrollArchive': archive,
    '@/lib/csrfProtection': { validateCsrfRequest },
    '@/lib/prisma': { prisma: {
      $queryRaw: async () => { reads++; if (fail) throw new Error('private database details'); return ciphertext ? [{ encrypted_payload: ciphertext }] : []; },
      $executeRaw: async (_sql, _id, encrypted) => { writes++; if (fail) throw new Error('private database details'); if (ciphertext) return 0; ciphertext = encrypted; return 1; },
    } },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'process', source)(
    id => { assert.ok(id in mocks, id); return mocks[id]; }, module, module.exports,
    { env: { PAYROLL_ENCRYPTION_KEY: configured ? key : '' } },
  );
  return { ...module.exports, reads: () => reads, writes: () => writes, ciphertext: () => ciphertext };
}

function request(method, body, origin = 'https://example.test') {
  return new Request('https://example.test/api/accounting/pay-stubs', {
    method,
    headers: { origin, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

test('payroll endpoints reject unapproved users, revoked access, and cross-origin writes before storage', async () => {
  for (const options of [{ actor: null }, { actor: 'admin@example.invalid' }, { allowed: false },
    { actor: 'david@pmcdecor.com', allowed: false }, { actor: 'jane@pmcdecor.com', allowed: false }]) {
    const app = setup(options);
    assert.equal((await app.GET(request('GET'))).status, 403);
    assert.equal((await app.POST(request('POST', fixture))).status, 403);
    assert.equal(app.reads(), 0);
    assert.equal(app.writes(), 0);
  }
  const app = setup();
  assert.equal((await app.POST(request('POST', fixture, 'https://other.example'))).status, 403);
  assert.equal(app.writes(), 0);
});

test('approved users with page permission can read the archive', async () => {
  for (const actor of ['david@pmcdecor.com', 'jane@pmcdecor.com']) {
    const app = setup({ actor });
    assert.equal((await app.POST(request('POST', fixture))).status, 201);
    const response = await app.GET(request('GET'));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, fixture);
  }
});

test('encrypted archives preserve full SSNs, are not cached, and cannot be overwritten', async () => {
  const app = setup();
  const saved = await app.POST(request('POST', fixture));
  assert.equal(saved.status, 201);
  assert.match(saved.headers.get('cache-control'), /private, no-store/);
  assert.ok(!app.ciphertext().includes(fixture.employees[0].ssn));
  const response = await app.GET(request('GET'));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /private, no-store/);
  assert.deepEqual((await response.json()).data, fixture);
  assert.equal((await app.POST(request('POST', fixture))).status, 409);
});

test('invalid input, missing key and storage errors do not save or leak details', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  const app = setup();
  assert.equal((await app.POST(request('POST', 'not json'))).status, 400);
  assert.equal((await app.POST(request('POST', { employees: [], paychecks: [] }))).status, 400);
  assert.equal(app.writes(), 0);
  const noKey = setup({ configured: false });
  assert.equal((await noKey.POST(request('POST', fixture))).status, 503);
  assert.equal(noKey.writes(), 0);
  const failed = await setup({ fail: true }).GET(request('GET'));
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /private database details/);
  assert.ok(errors.length > 0);
  assert.doesNotMatch(JSON.stringify(errors), /private database details|123-45-6789/);
});
