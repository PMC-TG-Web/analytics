import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as ticketLogic from '../src/lib/tmTicketTasks.ts';
import { ensureTicketPricingTask, signedTicketPage, ticketDueDate } from '../src/lib/tmTicketTasks.ts';

const start = new Date('2026-12-09T13:00:00Z');
const scope = { companyId: '11', projectId: '22' };
const signed = { id: 31, company_id: 11, project_id: 22, number: '0012', status: 'field_verified',
  customer_signature: { id: 4, created_at: start.toISOString() } };
const ticket = { ...scope, ticketId: '31', ticketNumber: '0012', dueDate: '2026-12-10' };

test('the customer signature sets eligibility and deadline, including when the ticket has since closed', () => {
  const rows = [
    signed,
    { ...signed, id: 32, status: 'closed', open: false },
    { ...signed, id: 33, updated_at: '2026-12-10T12:00:00Z', customer_signature: { id: 5, created_at: '2026-12-08T20:00:00Z' } },
    { ...signed, id: 34, status: 'open', customer_signature: null },
    { ...signed, id: 35, status: 'closed', customer_signature: null, company_signature: signed.customer_signature },
    { ...signed, id: 36, deleted_at: start.toISOString() },
    { ...signed, id: 37, customer_signature: { id: 7, created_at: 'invalid' } },
    { ...signed, id: 38, customer_signature: null, updated_at: start.toISOString() },
  ];
  const result = signedTicketPage({ time_and_material_entries: rows }, scope, start, new Set());
  assert.deepEqual(result.tickets.map(t => [t.ticketId, t.status, t.dueDate]), [
    ['31', 'pending', '2026-12-10'], ['32', 'pending', '2026-12-10'], ['33', 'historical', '2026-12-09'],
  ]);
  assert.equal(result.tickets[0].ticketNumber, '0012');
  assert.equal(result.awaitingSignature, true);
  assert.equal(result.missingSignatureDate, 2);
  assert.equal(result.count, 8);
});

test('invalid payloads and incorrect source identities fail the scan', () => {
  for (const payload of [{ error: true }, [null], [{ ...signed, id: 0 }],
    [{ ...signed, project_id: 23 }], [{ ...signed, company_id: 12 }]]) {
    assert.throws(() => signedTicketPage(payload, scope, start, new Set()), /Invalid Procore|identity mismatch/);
  }
});

test('the next business day uses the Eastern signature date and skips weekends and paid holidays', () => {
  const holidays = new Set(['2026-12-25', '2027-01-01']);
  for (const [signature, due] of [
    ['2026-12-10T02:00:00Z', '2026-12-10'], // Wednesday evening in Eastern time.
    ['2026-12-11T21:00:00Z', '2026-12-14'],
    ['2026-12-24T16:00:00Z', '2026-12-28'],
    ['2026-12-31T16:00:00Z', '2027-01-04'],
  ]) assert.equal(ticketDueDate(new Date(signature), holidays), due);
});

test('creates one private pricing task pointing to the exact signed ticket', async () => {
  const calls = [];
  const request = async (path, options) => {
    calls.push(path);
    if (!options) return [{ id: 90, description: '[analytics:tm-pricing:11:22:310]' }];
    const task = JSON.parse(options.body).task_item;
    assert.equal(options.method, 'POST');
    assert.equal(task.title, 'Price T&M ticket #0012 and prepare a change event');
    assert.match(task.description, /https:\/\/us02\.procore\.com\/webclients\/host\/companies\/11\/projects\/22\/tools\/timeandmaterials\/31\/show/);
    assert.ok(task.description.includes('[analytics:tm-pricing:11:22:31]'));
    assert.equal(task.due_date, ticket.dueDate);
    assert.equal(task.private, true);
    assert.equal(task.assigned_id, 43);
    assert.deepEqual(task.assignee_ids, [43, 45]);
    assert.deepEqual(task.distribution_member_ids, []);
    return { task_item: { id: 77 } };
  };
  assert.equal(await ensureTicketPricingTask(ticket, request, async () => [43, 45]), '77');
  assert.deepEqual(calls, ['/rest/v1.0/task_items?project_id=22&page=1&per_page=100', '/rest/v1.0/task_items?project_id=22']);
});

test('a lost creation acknowledgment is recovered from a later page even after the task is closed', async () => {
  const remote = Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, description: '' }));
  let posts = 0;
  const request = async (path, options) => {
    if (options) {
      posts++;
      remote.push({ id: 250, ...JSON.parse(options.body).task_item, status: 'closed', title: 'Priced' });
      throw new Error('Connection lost after save');
    }
    const page = Number(new URL(path, 'https://example.test').searchParams.get('page'));
    return remote.slice((page - 1) * 100, page * 100);
  };
  await assert.rejects(ensureTicketPricingTask(ticket, request, async () => [43]), /Connection lost/);
  assert.equal(await ensureTicketPricingTask(ticket, request, async () => assert.fail('Already assigned')), '250');
  assert.equal(posts, 1);
});

test('a missing PM or incomplete task list leaves creation for a retry', async () => {
  await assert.rejects(ensureTicketPricingTask(ticket, async (_, opts) => {
    assert.equal(opts, undefined);
    return [];
  }, async () => [0]), /No active PMC project manager/);
  await assert.rejects(ensureTicketPricingTask(ticket, async () => ({ error: true }),
    async () => assert.fail('Task lookup failed')), /Invalid Procore/);
});

test('repeated scans keep historical tickets and retry a new signature until its PM is assigned', async () => {
  const receipts = new Map();
  const tasks = [];
  let managers = [];
  let claimProject = true;
  const project = { ...scope, lastResult: null };
  const modules = {
    '@/lib/prisma': { prisma: {
      procoreSyncProjectState: { aggregate: async () => ({ _min: { createdAt: start } }) },
      holiday: { findMany: async () => [] },
      tmTicketTask: {
        createMany: async ({ data, skipDuplicates }) => {
          assert.ok(skipDuplicates);
          for (const t of data) if (!receipts.has(t.ticketId)) receipts.set(t.ticketId, { ...t, retryAt: new Date(0) });
        },
        findFirst: async ({ where }) => [...receipts.values()].find(t => t.status === where.status && t.retryAt <= where.retryAt.lte),
        updateMany: async ({ where, data }) => {
          const t = receipts.get(where.ticketId);
          if (t.status !== where.status || Number(t.retryAt) !== Number(where.retryAt)) return { count: 0 };
          Object.assign(t, data);
          return { count: 1 };
        },
      },
    } },
    '@/lib/procore': {
      getClientCredentialsToken: async () => 'token',
      makeRequest: async (path, token, options) => {
        if (path.includes('time_and_material_entries')) return [
          signed, { ...signed, id: 32, customer_signature: { id: 2, created_at: '2026-12-08T12:00:00Z' } },
        ];
        if (!options) return tasks;
        tasks.push({ id: 98, ...JSON.parse(options.body).task_item });
        return tasks.at(-1);
      },
    },
    '@/lib/procoreSyncQueue': {
      seedPmcProjectSyncQueue: async () => {},
      acquireProcoreWorker: async () => ({ acquired: true, leaseId: 'test' }),
      claimDueProject: async () => {
        if (!claimProject) return null;
        claimProject = false;
        return project;
      },
      finishProjectSync: async ({ result, success }) => { assert.equal(success, true); project.lastResult = result; },
      releaseProcoreWorker: async () => {},
    },
    '@/lib/procoreProductivityReviewTask': { resolveProjectManagerAssigneeIds: async () => managers },
    './tmTicketTasks': ticketLogic,
  };
  const source = fs.readFileSync('src/lib/tmTicketTaskWorker.ts', 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const module = { exports: {} };
  vm.runInNewContext(compiled.outputText, { require: name => modules[name], exports: module.exports, Date, Error });
  const tick = () => { claimProject = true; return module.exports.runTmTicketTasks(scope.companyId); };
  assert.equal((await tick()).read, 2);
  assert.equal(receipts.get('32').status, 'historical');
  const current = receipts.get('31');
  assert.equal((await tick()).retries, 1);
  assert.equal(current.lastError, 'No active PMC project manager.');
  assert.ok(current.retryAt > new Date());
  assert.equal(tasks.length, 0);
  current.retryAt = new Date(0);
  managers = [43];
  assert.equal((await tick()).sent, 1);
  assert.equal(current.taskId, '98');
  assert.equal(current.status, 'sent');
  assert.equal((await tick()).sent, 0);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].due_date, '2026-12-10');
});
