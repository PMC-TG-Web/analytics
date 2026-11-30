type CloseoutReport = {
  complete: boolean;
  cleanupCount: number;
  forecasts?: { editable: unknown[]; partial: unknown[] };
  issues: string[];
  sections: { title: string; rows: string[][] }[];
};

export function canPrepareCloseoutEmail(state: string, report?: CloseoutReport) {
  if (!report?.complete || report.cleanupCount !== 0) return false;
  if (state === 'closed') return true;
  return state === 'ready' && report.forecasts?.editable.length === 0 && report.forecasts.partial.length === 0;
}

const quantity = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
const date = (value: Date | string) => new Date(value).toLocaleDateString('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric',
});

function usageLine(label: string, unit: string, actual: number | null, estimate: number | null) {
  const recorded = actual == null ? 'no usage recorded' : `${quantity.format(actual)} ${unit} recorded`;
  const expected = estimate == null ? 'estimate unavailable' : `${quantity.format(estimate)} ${unit} estimated`;
  const ratio = actual != null && estimate > 0 ? ` (${percent.format(actual / estimate)} of estimate)` : '';
  return `${label} — ${recorded}, ${expected}${ratio}.`;
}

export function buildJobCloseoutEmail(job: {
  projectName: string; projectNumber?: string;
  run: { state: string; revision: number; generatedAt: Date | string; note?: string; report: CloseoutReport };
}, usage: {
  estimate: { name: string; hours: number | null; concrete: number | null } | null;
  timecardHours: number | null; pmHours: number | null; concreteCy: number | null; reviewLines: number; asOf: string;
}) {
  const { run } = job, { report } = run;
  if (!canPrepareCloseoutEmail(run.state, report)) throw Error('The closeout report is still under review.');
  const labor = usage.timecardHours == null && usage.pmHours == null ? null : (usage.timecardHours ?? 0) + (usage.pmHours ?? 0);
  const project = [job.projectNumber, job.projectName].filter(Boolean).join(' · ').replace(/[\r\n]+/g, ' ');
  const rows = (title: string) => report.sections.find(s => s.title === title)?.rows ?? [];
  const balances = new Map(rows('Reconciliation').map(([label, amount]) => [label, amount]));
  const pnl = rows('Profit and margin').find(([label]) => label === 'QBO P&L');
  const forecast = balances.get('Forecast to Complete on all rows') ?? balances.get('Forecast to Complete');
  const overruns = rows('Budget overruns');
  const changes = rows('Prime contract change orders').filter(r => r[2] === 'approved');
  const mentions: string[] = [];
  if (changes.length) {
    mentions.push('Approved change orders include ' + changes.slice(0, 5)
      .map(r => `#${r[0]} ${r[1].trim()} (${r[3]})`).join(', ')
      + (changes.length > 5 ? ` and ${changes.length - 5} more` : '') + '.');
  }
  if (overruns.length) {
    mentions.push(`${overruns.length} budget ${overruns.length === 1 ? 'line exceeded its' : 'lines exceeded their'} projected budget. ` +
      'The largest ' + (overruns.length === 1 ? 'was ' : 'were ') + overruns.slice(0, 3).map(r => `${r[1] || r[0]} (${r[4]} over)`).join(', ') + '.');
  }
  const otherIssues = report.issues.filter(issue => !/^\d+ budget line\(s\) have actual costs above Projected Budget\.$/.test(issue));
  mentions.push(...otherIssues.slice(0, 3));
  if (otherIssues.length > 3) mentions.push(`${otherIssues.length - 3} additional findings are recorded in the office review.`);
  if (run.note?.trim()) mentions.push('Office review note — ' + run.note.trim());
  if (usage.reviewLines) mentions.push(`${usage.reviewLines} field usage ${usage.reviewLines === 1 ? 'group needs' : 'groups need'} coding or quantity review and may affect recorded totals.`);

  return [
    `Subject: Job closeout — ${project}`, '',
    run.state === 'closed' ? `Office closeout is signed off for ${project}.` : `The closeout figures for ${project} are ready for office signoff.`,
    '', 'Labor and concrete',
    usageLine('Labor', 'hr', labor, usage.estimate?.hours ?? null),
    ...(usage.pmHours ? [`Labor includes ${quantity.format(usage.timecardHours ?? 0)} timecard hours and ${quantity.format(usage.pmHours)} project management closeout hours.`] : []),
    usageLine('Concrete used', 'CY', usage.concreteCy, usage.estimate?.concrete ?? null),
    ...(usage.estimate ? [`Compared with the selected estimate “${usage.estimate.name}”.`] : []),
    '', 'Financial closeout',
    ...(pnl ? [`QuickBooks accrual sales ${pnl[1]}, cost ${pnl[2]}, profit ${pnl[3]} (margin ${pnl[4]}).`] : []),
    `Forecast to complete — ${forecast ?? 'unavailable'}.`,
    ...(balances.has('Open invoices less open credits') ? [`Open invoices less open credits — ${balances.get('Open invoices less open credits')}.`] : []),
    ...(mentions.length ? ['', 'Notable mentions', ...mentions.map(v => '• ' + v)] : []),
    '', `Closeout report ${run.revision} dated ${date(run.generatedAt)}. Field usage and estimate read ${date(usage.asOf)}.`,
  ].join('\n');
}
