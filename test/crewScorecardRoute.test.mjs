import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { canAccessCrewScorecard } from '../src/lib/crewScorecardAccess.ts';
import { crewWeekRange } from '../src/lib/crewScorecard.ts';
import { canAccessHelpGuide, getHelpGuideSummaryForPath } from '../src/lib/helpGuides/catalog.ts';
import { resolvePermissionForPath } from '../src/lib/permissionRoutes.js';

const compiled = ts.transpileModule(readFileSync(new URL('../src/app/api/crew-scorecard/route.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const owner = 'todd@pmcdecor.com';

function setup({ actor = owner, permission = true, company = 'configured-company', fail = false, authFail = false } = {}) {
  const calls = [];
  const logs = [];
  const mocks = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/lib/crewScorecardAccess': { canAccessCrewScorecard },
    '@/lib/requestUser': { getRequestUserEmail: async () => { calls.push('identity'); if (authFail) throw new Error('private connection details'); return actor; } },
    '@/lib/permissions': { hasDatabasePageAccess: async (_prisma, email, page) => {
      assert.equal(email, actor);
      assert.equal(page, 'page:/crew-scorecard');
      calls.push('permission');
      return permission;
    } },
    '@/lib/prisma': { prisma: {} },
    '@/lib/crewScorecard': { crewWeekRange },
    '@/lib/loadCrewScorecard': { loadCrewScorecard: async (companyId, week) => {
      calls.push({ companyId, week });
      if (fail) throw new Error('private database URL and credentials');
      return { companyId, week, crews: [] };
    } },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'process', 'console', compiled)(
    id => { assert.ok(id in mocks, id); return mocks[id]; }, module, module.exports,
    { env: { PROCORE_COMPANY_ID: company } }, { error: (...args) => logs.push(args) },
  );
  return { ...module.exports, calls, logs };
}
const request = (url = 'https://app.example.test/api/crew-scorecard?week=2026-10-19') => ({ nextUrl: new URL(url) });

test('page, API and help require Analytics, without widening adjacent paths', () => {
  for (const path of ['/crew-scorecard', '/api/crew-scorecard', '/help/crew-scorecard']) assert.equal(resolvePermissionForPath(path), 'analytics');
  for (const path of ['/crew-scorecard-other', '/api/crew-scorecard-other', '/help/crew-scorecard-other']) assert.equal(resolvePermissionForPath(path), null);
});

test('only the designated account can read the live API, and it still needs page permission', async () => {
  for (const [options, status, calls] of [
    [{ actor: null }, 401, ['identity']],
    [{ actor: 'admin@example.test', permission: true }, 403, ['identity']],
    [{ actor: `${owner}.example.test` }, 403, ['identity']],
    [{ permission: false }, 403, ['identity', 'permission']],
  ]) {
    const route = setup(options);
    const response = await route.GET(request());
    assert.equal(response.status, status);
    assert.match(response.headers.get('Cache-Control'), /private, no-store/);
    assert.deepEqual(route.calls, calls);
  }

  const route = setup({ actor: ` ${owner.toUpperCase()} ` });
  assert.equal((await route.GET(request())).status, 200);
  assert.deepEqual(route.calls, ['identity', 'permission', { companyId: 'configured-company', week: '2026-10-19' }]);
});

test('read-only API uses the configured company rather than user-supplied identity and never caches', async () => {
  const route = setup();
  const response = await route.GET(request('http://localhost:3000/api/crew-scorecard?week=2026-10-19&companyId=other'));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).companyId, 'configured-company');
  assert.match(response.headers.get('Cache-Control'), /private, no-store/);
  assert.deepEqual(route.calls.at(-1), { companyId: 'configured-company', week: '2026-10-19' });
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) assert.equal(route[method], undefined);
});

test('invalid dates and missing configuration cannot start a report read', async () => {
  for (const week of ['', '2026-10-20', '2026-02-30', 'bad']) {
    const route = setup();
    const response = await route.GET(request(`http://localhost:3000/api/crew-scorecard?week=${week}`));
    assert.equal(response.status, 400);
    assert.ok((await response.json()).error);
    assert.deepEqual(route.calls, ['identity', 'permission']);
  }
  const route = setup({ company: '' });
  assert.equal((await route.GET(request())).status, 503);
  assert.deepEqual(route.calls, ['identity', 'permission']);
});

test('read and authentication errors are logged without secrets and never returned as empty success', async () => {
  for (const options of [{ fail: true }, { authFail: true }]) {
    const route = setup(options);
    const response = await route.GET(request());
    assert.equal(response.status, 503);
    const body = await response.text();
    assert.match(body, /No partial totals/);
    assert.doesNotMatch(body, /private database|credentials|connection details/);
    assert.equal(route.logs.length, 1);
    assert.doesNotMatch(JSON.stringify(route.logs), /credentials|connection details/);
  }
});

test('the server page checks both gates and the Help directory follows the same restriction', () => {
  const page = readFileSync(new URL('../src/app/crew-scorecard/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /!canAccessCrewScorecard\(email\) \|\| !await hasDatabasePageAccess\(prisma, email, 'page:\/crew-scorecard'\)\) notFound\(\)/);

  const guide = getHelpGuideSummaryForPath('/crew-scorecard');
  const permissions = ['page:/help/crew-scorecard'];
  assert.equal(canAccessHelpGuide(permissions, guide, owner), true);
  assert.equal(canAccessHelpGuide(permissions, guide, 'admin@example.test'), false);
  assert.equal(canAccessHelpGuide([], guide, owner), false);
});
