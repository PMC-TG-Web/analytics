import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';
import { budgetReview, buildCloseout, compareApplications, compareBills } from '../src/lib/jobCloseout.mjs';
import { changeCloseout, closeoutFolder, CloseoutFolderError, closeoutQueue } from '../src/lib/jobCloseoutStore.mjs';
import { readAia, readApplication, readProjectAia } from '../scripts/lib/jobCloseoutAia.mjs';
import { apiPagePermissions } from '../src/lib/independentPagePermissions.js';

test('project AIA folders retain separate sequences, shared invoice matching and source evidence', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'closeout-series-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { folder: 'Main', additionalFolders: ['TM', './Main'] };
  async function save(folder, file, amount) {
    const book = XLSX.utils.book_new(), sheet = XLSX.utils.aoa_to_sheet([]);
    for (const [cell, value] of Object.entries({ V2: 1, V3: 46100, B31: 'Current Payment Due', I31: amount }))
      XLSX.utils.sheet_add_aoa(sheet, [[value]], { origin: cell });
    XLSX.utils.book_append_sheet(book, sheet, 'Application for Payment');
    await writeFile(path.join(root, folder, file), XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
  }
  for (const folder of ['Main', 'TM']) await mkdir(path.join(root, folder));
  await save('Main', 'application.xlsx', 5);
  await save('TM', 'application.xlsx', 7);
  const both = await readProjectAia(root, 'Main', config);
  assert.equal(both.complete, true);
  assert.deepEqual(both.folders, ['Main', 'TM']);
  assert.deepEqual(both.apps.map(a => a.file), ['Main', 'TM'].map(f => path.join(f, 'application.xlsx')));
  const bills = both.apps.map(a => ({ number: a.file, date: a.date, amount: a.amount }));
  assert.equal(compareApplications(both.apps, bills).issues.length, 0);
  assert.equal((await readProjectAia(root, 'TM', config)).apps.length, 1);
  await save('TM', 'revision.xlsx', 7);
  const issue = await readProjectAia(root, 'Main', config);
  assert.equal(issue.complete, false);
  assert.ok(issue.issues.some(s => s.startsWith('TM') && s.includes('Duplicate application')));
  const unavailable = await readProjectAia(root, 'Main', { folder: 'Main', additionalFolders: ['missing'] });
  assert.equal(unavailable.apps.length, 1);
  assert.equal(unavailable.complete, false);
});
import { resolvePermissionForPath } from '../src/lib/permissionRoutes.js';

test('closeout cards use the shared office mark and keep PM review order within each group', async () => {
  const reviews = ['4', '3', '2', '1'].map((projectId) => ({
    projectId, projectName: 'Warehouse', completionCount: 1, status: 'completed',
    reviewedAt: new Date('2026-11-0' + projectId), closeouts: [{ cycle: 1, state: 'ready' }],
  }));
  const marks = new Map([['4', true], ['3', false], ['2', true], ['99', true]]);
  const db = {
    productivityProjectReview: { async findMany({ where, orderBy }) {
      assert.equal(where.companyId, 'company');
      assert.equal(where.status, 'completed');
      assert.deepEqual(orderBy, { reviewedAt: 'desc' });
      return reviews.filter(r => !where.projectId || r.projectId === where.projectId);
    } },
    productivityOfficeReview: { async findMany({ where }) {
      assert.equal(where.companyId, 'company');
      assert.equal(where.reviewed, true);
      return where.projectId.in.filter(id => marks.get(id)).map(projectId => ({ projectId }));
    } },
  };
  const read = async (id) => (await closeoutQueue(db, 'company', id)).map(job => [job.projectId, job.officeReviewed]);
  assert.deepEqual(await read(), [['3', false], ['1', false], ['4', true], ['2', true]]);
  assert.deepEqual(await read('4'), [['4', true]]);
  assert.deepEqual(await read('99'), []);
  marks.set('4', false);
  assert.deepEqual(await read(), [['4', false], ['3', false], ['1', false], ['2', true]]);
});

const zeros = Object.fromEntries(
  [
    'original_budget_amount',
    'Approved Budget Changes',
    'Approved COs',
    'Pending COs',
    'Revised Budget',
    'Projected Budget',
    'Direct Costs',
    'Job to Date Costs',
    'Pending Cost Changes',
    'Projected Costs',
    'Estimated Cost at Completion',
    'Projected over Under',
  ].map((k) => [k, '0.00']),
);
const row = {
  ...zeros,
  id: '101',
  wbs_code_id: 'w',
  budgeted: true,
  deletable: true,
  budget_forecast: { amount: 0 },
};
const summary = { ...row, budget_line_item_ids: ['101'] };
test('proposals require a full roster, zero activity, and a deletable row', () => {
  assert.equal(budgetReview(summary, [row]).cleanup.length, 1);
  assert.equal(budgetReview(summary, [{ ...row, deletable: false }]).cleanup.length, 0);
  assert.equal(budgetReview(summary, [{ ...row, budget_notes: 'retain' }]).cleanup.length, 0);
  assert.throws(() => budgetReview(summary, []), /rosters/);
  const forecast = { amount: 23 };
  assert.match(
    budgetReview({ ...summary, budget_forecast: forecast }, [{ ...row, budget_forecast: forecast }]).cleanup[0][3],
    /Set forecast/,
  );
});
test('customized Standard Budget uses visible cost columns without converting missing source values into zero', () => {
  const custom = { ...row, 'Direct Costs': 12 };
  for (const field of ['Job to Date Costs', 'Pending Cost Changes', 'Revised Budget']) delete custom[field];
  const totals = { ...custom, budget_line_item_ids: ['101'] };
  assert.equal(budgetReview(totals, [custom]).actualColumn, 'Direct Costs');
  assert.equal(budgetReview(totals, [custom]).overruns[0][3], '$12.00');
  assert.throws(() => budgetReview(totals, [{ ...custom, 'Direct Costs': null }]), /Incomplete budget column/);
});
test('displayed AIA cents, shifted payment label and dates survive reading', () => {
  const book = {
    SheetNames: ['Application for Payment'],
    Sheets: {
      'Application for Payment': {
        V2: { v: 4 },
        V3: { v: 46000 },
        B35: { t: 's', v: '8. CURRENT PAYMENT DUE' },
        I35: { t: 'n', v: 10.125, w: '$10.12' },
      },
    },
  };
  const app = readApplication(book, 'April.xls');
  assert.equal(app.amount, 1012);
  assert.match(app.cell, /I35/);
  const inv = { id: '1', number: '12', date: app.date, amount: 1013 };
  assert.match(compareApplications([app], [inv]).issues.join(' '), /\$0.01/);
  assert.match(compareApplications([app], [inv, { ...inv, id: '2' }]).issues.join(' '), /no unique/);
});
test('undated negative payment stays in the report and reconciles only to a unique credit memo', () => {
  const sheet = {
    V2: { v: 3 },
    A31: { t: 's', v: 'Current Payment Due' },
    I31: { t: 'n', v: -12.305, w: '-12.31' },
  };
  const book = { SheetNames: ['Application for Payment'], Sheets: { 'Application for Payment': sheet } };
  const app = readApplication(book, 'Credit.xlsx');
  assert.equal(app.date, null);
  const memo = { id: 'c1', number: '200', date: '2026-08-04', amount: 1231 };
  const invoice = { ...memo, id: 'i1' };
  const result = compareApplications([app], [invoice], [memo]);
  assert.deepEqual(result.evidenceIssues, []);
  assert.deepEqual(result.rows[0].slice(3), ['-$12.31', 'Credit memo #200', '2026-08-04', '-$12.31', '$0.00']);
  assert.match(result.issues.join(' '), /blank Period To/);
  for (const candidates of [[], [memo, { ...memo, id: 'c2' }]]) {
    assert.equal(compareApplications([app], [invoice], candidates).evidenceIssues.length, 1);
  }
  assert.equal(compareApplications([app, { ...app, number: '4' }], [], [memo]).evidenceIssues.length, 2);
  sheet.V3 = { v: 'bad' };
  assert.throws(() => readApplication(book, 'Credit.xlsx'), /Period To/);
});

test('a blank final portal application goes to office review without claiming an invoice', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'closeout-aia-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'job');
  await mkdir(folder);
  function write(file, { number, amount, date, note }) {
    const book = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([]);
    for (const [cell, value] of Object.entries({ V2: number, V3: date, B31: 'Current Payment Due', I31: amount })) {
      if (value != null) XLSX.utils.sheet_add_aoa(sheet, [[value]], { origin: cell });
    }
    XLSX.utils.book_append_sheet(book, sheet, 'Application for Payment');
    if (note) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[note]]), 'Billing notes');
    return writeFile(path.join(folder, file), XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
  }
  await write('Z-first.xlsx', { number: 1, amount: 5, date: 46100 });
  async function review(secondFile, fields) {
    await write(secondFile, { number: 2, ...fields });
    const aia = await readAia(root, 'job');
    await unlink(path.join(folder, secondFile));
    return buildCloseout({
      projectId: '12', budget: summary, lines: [row], primes: [], changes: [], headers: [], aia,
      qbo: { cost: 0, sales: 500, profit: 500, bills: [], credits: [], invoices: [
        { number: '11', date: aia.apps[0].date, amount: 500, balance: 0 },
        { number: '12', date: '2026-05-01', amount: 0, balance: 0 },
      ] },
    });
  }
  for (const [file, fields, portal, due] of [
    ['A-final_GCPay.xlsx', { amount: -0.001 }, 'GC Pay', '$0.00'],
    ['A-final.xlsx', { note: 'Submit via PROCORE PAY.' }, 'Procore Pay', 'Not entered'],
  ]) {
    const report = await review(file, fields);
    assert.equal(report.complete, true);
    assert.deepEqual(report.aiaEvidenceIssues, []);
    assert.ok(report.issues.some((issue) => issue.includes('Final AIA #2') && issue.includes(portal)));
    const rows = report.sections.find((s) => s.title.startsWith('AIA applications')).rows;
    assert.deepEqual(rows[1].slice(3), [due, 'Review final billing in ' + portal, '—', '—', '—']);
    assert.equal(rows[2][4], 'Invoice #12');
    const totals = Object.fromEntries(report.sections.find((s) => s.title === 'Reconciliation').rows);
    assert.equal(totals['Net AIA current payments due (files read)'], fields.amount == null ? 'Unavailable' : '$5.00');
  }
  for (const [file, fields] of [
    ['GC Pay.xlsx', { amount: 1 }],
    ['GC Pay.xlsx', { amount: 'pending' }],
    ['gc payroll.xlsx', {}],
    ['Procore Pay.xlsx', { number: 3, amount: 0 }],
    ['Procore Pay.xlsx', { number: 1, amount: 0 }],
  ]) {
    const report = await review(file, fields);
    assert.equal(report.complete, false);
    assert.ok(!report.issues.some((issue) => issue.startsWith('Final AIA')));
  }
  await write('Third.xlsx', { number: 3, date: 46130, amount: 10 });
  assert.equal((await review('GC Pay.xlsx', {})).complete, false);
});

test('AIA credits reduce net applications without reducing the gross invoice comparison', () => {
  const app = { number: '1', date: '2026-08-01', file: 'One.xlsx', cell: 'I31', amount: 10000 };
  const credit = { ...app, number: '2', file: 'Two.xlsx', date: null, amount: -1000 };
  const input = {
    projectId: '12',
    budget: summary,
    lines: [row],
    primes: [],
    changes: [],
    headers: [],
    qbo: {
      cost: 0,
      sales: 9000,
      profit: 9000,
      bills: [],
      invoices: [{ id: 'i', number: '88', date: app.date, amount: 10000, balance: 0 }],
      credits: [{ id: 'c', number: '89', date: '2026-08-04', amount: 1000, balance: 0 }],
    },
    aia: { apps: [app, credit], issues: [], complete: true, schedule: [] },
  };
  const report = buildCloseout(input);
  const measures = Object.fromEntries(report.sections.find((s) => s.title === 'Reconciliation').rows);
  assert.equal(report.complete, true);
  assert.equal(measures['Net AIA current payments due (files read)'], '$90.00');
  assert.equal(measures['Gross invoices less positive AIA applications'], '$0.00');
  const pending = buildCloseout({ ...input, qbo: { ...input.qbo, credits: [] } });
  assert.equal(pending.complete, false);
  assert.match(pending.aiaEvidenceIssues[0], /Two.xlsx/);
});

test('direct cost discrepancies retain the record and line amounts for review', async () => {
  const { checkDirectCostLines } = await import('../src/lib/jobCloseout.mjs');
  const lines = [{ project: { id: '12' }, holder: { id: 31 }, amount: 7 }];
  assert.deepEqual(checkDirectCostLines('12', [{ id: 31, status: 'approved', amount: 8 }], lines), [
    ['31', 'approved', '$8.00', '$7.00', '-$1.00'],
  ]);
  assert.throws(() => checkDirectCostLines('99', [], lines), /another project/);
});
test('unlinked manual offsets cannot clear an individual bill by amount alone', () => {
  const result = compareBills('12', [{ id: 'x', amount: 10 }], [{ id: '11', amount: 1000, number: 'A' }]);
  assert.equal(result.issues.length, 2);
  assert.equal(
    compareBills('12', [{ id: 'x', origin_id: '11|12', amount: 10 }], [{ id: '11', amount: 1000, number: 'A' }])
      .issues.length,
    0,
  );
});
test('gross invoices, credits, signed adjustments, and profit margins have separate bases', () => {
  const report = buildCloseout({
    projectId: '12',
    budget: summary,
    lines: [row],
    primes: [{ revised_contract_amount: 80 }],
    changes: [{ id: 'c', number: '1', title: 'Deduction', status: 'approved', grand_total: -20, line_items: [] }],
    headers: [],
    qbo: {
      cost: 6000,
      sales: 8000,
      profit: 2000,
      bills: [],
      invoices: [{ date: '2026-01-01', number: '1', amount: 10000, balance: 4000 }],
      credits: [{ number: '2', amount: 2000, balance: 2000 }],
    },
    aia: { apps: [], issues: ['Missing AIA'], complete: false, schedule: [] },
    signed: [{ packageId: 'c', amount: -19, reference: 'signed CO' }],
  });
  assert.equal(report.complete, false);
  const rows = report.sections.find((s) => s.title === 'Profit and margin').rows;
  assert.equal(rows[0].at(-1), '25.00%');
  assert.equal(rows[1][1], '$81.00');
  assert.ok(
    report.sections
      .find((s) => s.title === 'Reconciliation')
      .rows.some(([k, v]) => k === 'Net billing' && v === '$80.00'),
  );
});
test('a refresh saves the portable project folder from an Explorer path', async () => {
  const folder = 'Contractor/Completed/Project';
  const absolute = '"C:\\Users\\Estimator\\Sales\\AIA Documents\\Contractor\\Completed\\Project"';
  for (const input of [
    absolute,
    '\\\\server\\sales\\aia documents\\' + folder + '\\',
    'AIA Documents/' + folder,
    folder,
  ]) {
    assert.equal(closeoutFolder(input), folder);
  }
  for (const input of [
    'C:\\Other\\Project',
    'C:\\Sales\\AIA Documents',
    'Contractor\\..\\Outside',
    'C:\\AIA Documents\\file.xlsx',
  ]) {
    assert.throws(() => closeoutFolder(input), CloseoutFolderError);
  }
  assert.equal(closeoutFolder(' '), null);
  let created;
  const tx = {
    $queryRaw: async () => [{ id: 'r', completion_count: 1 }],
    jobCloseoutRun: {
      findFirst: async () => ({ id: 'old', revision: 1, state: 'partial' }),
      create: async ({ data }) => {
        created = data;
      },
    },
  };
  const db = { $transaction: (action) => action(tx) };
  assert.equal(
    await changeCloseout(db, '9', 'office', {
      projectId: '123',
      runId: 'old',
      cycle: 1,
      action: 'refresh',
      folder: absolute,
    }),
    true,
  );
  assert.equal(created.folder, folder);
});

test('signoff checks current PM cycle, revision, sources, cleanup and accepted variances', async () => {
  let saved = 0;
  const run = {
    id: 'abc',
    state: 'ready',
    report: { complete: true, cleanupCount: 0, issues: ['Penny difference'] },
  };
  const tx = {
    $queryRaw: async () => [{ id: 'r', completion_count: 2 }],
    jobCloseoutRun: { findFirst: async () => run, updateMany: async () => ({ count: ++saved }) },
  };
  const db = { $transaction: (operate) => operate(tx) };
  const input = { action: 'close', projectId: '123', cycle: 2, runId: 'abc', note: 'Reviewed rounding.' };
  for (const bad of [{ cycle: 1 }, { runId: 'older' }, { note: '' }])
    assert.equal(await changeCloseout(db, '9', 'reviewer', { ...input, ...bad }), false);
  run.report.complete = false;
  assert.equal(await changeCloseout(db, '9', 'reviewer', input), false);
  run.report.complete = true;
  run.report.cleanupCount = 1;
  assert.equal(await changeCloseout(db, '9', 'reviewer', input), false);
  run.report.cleanupCount = 0;
  assert.equal(await changeCloseout(db, '9', 'reviewer', input), true);
});
test('both API methods and Help require the closeout permission', () => {
  for (const method of ['GET', 'POST'])
    assert.deepEqual(apiPagePermissions('/api/accounting/job-closeout', method), [
      'page:/accounting/job-closeout',
    ]);
  for (const path of ['/accounting/job-closeout', '/help/job-closeout', '/api/accounting/job-closeout'])
    assert.equal(resolvePermissionForPath(path), 'job-closeout');
});
