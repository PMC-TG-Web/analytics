import test from 'node:test';
import assert from 'node:assert/strict';
import { buildJobCloseoutEmail, canPrepareCloseoutEmail } from '../src/lib/jobCloseoutEmail.ts';
import { selectBoardEstimate } from '../src/lib/estimatingDashboardLogic.ts';

const report = {
  complete: true, cleanupCount: 0, forecasts: { editable: [], partial: [] }, issues: [],
  sections: [
    { title: 'Profit and margin', rows: [['QBO P&L', '$100.00', '$75.00', '$25.00', '25.00%']] },
    { title: 'Reconciliation', rows: [['Forecast to Complete', '$0.00'], ['Open invoices less open credits', '$10.00']] },
    { title: 'Budget overruns', rows: [['123', 'Slab labor', '$10.00', '$11.00', '$1.00']] },
    { title: 'Prime contract change orders', rows: [['001', 'Extra footings', 'approved', '$12.50'], ['002', 'Pending work', 'draft', '$50.00']] },
  ],
};
const job = { projectName: 'Fire Station', projectNumber: '2501', run: {
  revision: 9, state: 'ready', generatedAt: '2026-11-30T15:00:00Z', report,
} };
const usage = { estimate: { name: 'Bid', hours: 80, concrete: 50 }, timecardHours: 70, pmHours: 5,
  concreteCy: 60, reviewLines: 0, asOf: '2026-11-30T15:02:00Z' };

test('copyable draft includes field totals, uncapped percentages, financials and specific findings', () => {
  const email = buildJobCloseoutEmail(job, usage);
  for (const phrase of ['Subject: Job closeout — 2501 · Fire Station', 'ready for office signoff', '75 hr recorded, 80 hr estimated (93.8%',
    '60 CY recorded, 50 CY estimated (120%', '70 timecard hours and 5 project management', '$25.00 (margin 25.00%)',
    'Forecast to complete — $0.00', 'Open invoices less open credits — $10.00', 'Extra footings ($12.50)', 'Slab labor ($1.00 over)']) {
    assert.ok(email.includes(phrase), phrase);
  }
  assert.doesNotMatch(email, /Pending work|is signed off/);
});

test('signoff uses the saved note and all-row forecast, including historical signed revisions', () => {
  const signed = { ...job, run: { ...job.run, state: 'closed', note: 'Reviewed with the PM.', report: {
    ...report, forecasts: undefined, sections: [...report.sections.filter(s => s.title !== 'Reconciliation'),
      { title: 'Reconciliation', rows: [['Forecast to Complete on budgeted rows', '$0.00'], ['Forecast to Complete on all rows', '$12.34']] }],
  } } };
  const email = buildJobCloseoutEmail(signed, usage);
  assert.match(email, /Office closeout is signed off/);
  assert.match(email, /Office review note — Reviewed with the PM/);
  assert.match(email, /Forecast to complete — \$12\.34/);
});

test('missing evidence and zero denominators never produce invented percentages', () => {
  const empty = buildJobCloseoutEmail(job, { ...usage, estimate: null, timecardHours: null, pmHours: null, concreteCy: null, reviewLines: 2 });
  assert.match(empty, /Labor — no usage recorded, estimate unavailable/);
  assert.match(empty, /2 field usage groups need/);
  assert.doesNotMatch(empty, /% of estimate|NaN|Infinity/);
  const zero = buildJobCloseoutEmail(job, { ...usage, estimate: { name: 'Bid', concrete: 0, hours: 10 }, timecardHours: 0, pmHours: null });
  assert.match(zero, /0 hr recorded, 10 hr estimated \(0% of estimate\)/);
  assert.match(zero, /60 CY recorded, 0 CY estimated\./);
});

test('only eligible current revisions can generate an overview', () => {
  for (const state of ['queued','running','partial','approved','retrying','failed']) assert.equal(canPrepareCloseoutEmail(state, report), false);
  for (const fields of [{ complete: false }, { cleanupCount: 1 }, { forecasts: undefined },
    { forecasts: { editable: [], partial: [{}] } }, { forecasts: { editable: [{}], partial: [] } }]) {
    assert.equal(canPrepareCloseoutEmail('ready', { ...report, ...fields }), false);
  }
});

test('email and Estimating select the same populated proposal from the board total', () => {
  const proposal = (id, total) => ({ proposalId: id, payload: { type: 'ESTIMATE', total }, normalizedLineCount: 2 });
  const proposals = [proposal('1', 100), proposal('2', 120), { ...proposal('3', 125), payload: { type: 'CHANGE_ORDER', total: 125 } }];
  assert.equal(selectBoardEstimate(proposals, { stats: { total: 100 } }).proposalId, '1');
  assert.equal(selectBoardEstimate(proposals, { stats: { total: 125 } }).proposalId, '2');
});
