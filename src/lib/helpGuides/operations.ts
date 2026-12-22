import { defineGuide } from './defineGuide.ts';

export const operationsGuide = defineGuide('operations', {
  updated: '2026-12-22',
  purpose: 'See what concrete crews earned from recorded production and what the logged work cost. This field estimate helps you investigate jobs. Accounting revenue, invoices, payroll and supplier bills can differ.',
  steps: [
    { title: 'Choose the work dates', body: 'Start with **Yesterday**, or choose **From** and **Through** and click **Apply** for up to 31 calendar days. Shortcuts use Eastern time. Select one project to narrow all totals.' },
    { title: 'Check coverage', body: 'Read the included job-day count. Open **Review** to find missing prices, conflicting hours or quantities over plan. A job-day means one project on one work date.' },
    { title: 'Trace the result', body: 'Use **By job** to see the lowest gross profit first or **By day** to see recent work. Expand a row to compare opening and closing progress and see the cost sources. **Refresh** rereads saved data without running a Procore sync.' },
  ],
  data: [
    'Only jobs with reported hours or used quantities appear. The internal operations project, deleted records, Billing File entries, delivery-only entries and zero-dollar Production Qty tracking rows are omitted. Missing field entries can distort results.',
    'Sold value uses an approved or executed original prime contract when available, otherwise the linked Bid Board or selected estimate. Approved changes from Estimating are added once. A new PO plan, changed contract, edited log or price can change past results.',
    'Approved daily logs contribute quantity used against current purchase orders. Concrete and rebar each carry 50% when both are planned. A single planned category carries 100%. Within each category, quantities are pooled by unit and the unit percentages are averaged, capped at 100% each. Hours, deliveries, mesh and chairs do not earn revenue.',
    'An employee rate applies to a timecard with a unique work login match or, when the login is absent, one exact employee name match. Group labor logs and other hours use standard rates. Same-code timecards replace log hours for the job-day. Differences require review.',
    'Standard labor uses the saved catalog category, then slab-on-grade or travel, with the existing project management rate and compatible budget fallback. Set the employee hourly rate to the cost you want included. Payroll burden and overtime premiums are not added automatically.',
    'Other used items use saved catalog matches, PO unit prices or one compatible budget rate. Current prices also apply to previous days. Unlogged expenses, later vendor invoices and monthly adjustments are outside this estimate.',
  ],
  terms: [
    ['Earned revenue', 'Sold value times the change in cumulative concrete and rebar progress. A prep day can earn zero. Usage after 100% still incurs cost.'],
    ['Gross profit', 'Earned revenue less estimated direct cost. All included prep costs reduce the period profit.'],
    ['Estimated GP%', 'Total gross profit divided by total earned revenue. A dash means there is no positive revenue or no complete job-day.'],
    ['Review', 'Excluded job-days contribute neither revenue nor cost to totals. Notes identify issues to investigate on included days. This view filters the detail list only.'],
  ],
  example: 'A $100,000 job moves from 20% to 30% concrete while rebar stays at 40%. With both planned, overall progress rises five points. That earns $5,000. With $3,500 in costs, gross profit is $1,500 and GP is 30%. Including a prior $500 prep day brings GP to 20%.',
  checks: [
    'If revenue is low, compare **Last 7 days** with the pour day. Check used quantities, PO units, approved changes and plans that reached 100%. Extra usage outside the current plan may have cost without earning additional revenue.',
    'For excluded days, verify the linked sale, PO line, catalog price, hours and approval. Check subcontractor costs separately. Individual wages are never listed here.',
    'Check the entry and catalog timestamps. Refresh after the source sync finishes. The estimating data can take a minute to refresh. A day with no logs at all cannot appear as a missing day.',
  ],
});
