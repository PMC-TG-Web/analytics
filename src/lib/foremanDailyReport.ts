import { dailyLogIssueUrl } from './qboIssueLinks.ts';
import { isSubcontractorTimecard } from './qboSubcontractorExclusions.js';

export const foremanTitles = ['foreman', 'forman', 'lead foreman', 'lead foreman / project manager'];
export const foremanReportBcc = 'todd@pmcdecor.com';

export type Foreman = { id: string; firstName: string; email: string };
export type DailyProject = { id: string; name: string; number: string | null };
export type DailyLine = {
  projectId: string; creator: string | null; login: string | null; item: string | null;
  used: number | null; delivered: number | null; unit: string | null; notes: string | null; status: string | null;
};
export type DailyCard = {
  projectId: string; login: string | null; workerLogin: string | null; workerId: string | null;
  partyName: string | null; party: string | null; hours: number | null;
};
export type DailyAssignment = { projectId: string; employeeId: string };
export type ForemanDay = {
  foremen: Foreman[]; projects: DailyProject[]; lines: DailyLine[]; cards: DailyCard[]; assignments: DailyAssignment[];
};

const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function dueForemanWorkDate(now: Date): string | null {
  const p = Object.fromEntries(eastern.formatToParts(now).map(part => [part.type, part.value]));
  if (p.hour !== '05' || Number(p.minute) < 45) return null;
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day - 1)).toISOString().slice(0, 10);
}

function clean(value: string | null) { return value?.trim().toLowerCase() || ''; }
function escape(value: string | null) {
  return (value || '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
function quantity(value: number | null, unit: string | null) {
  return value == null ? '—' : `${value.toLocaleString('en-US', { maximumFractionDigits: 12 })} ${unit || '(unit unavailable)'}`;
}

type HourTotal = { hours: number | null; missing: number };

// Only use a legacy login or display name as an alias when it identifies one worker.
function rememberWorker(index: Map<string, string | null>, alias: string, key: string) {
  if (alias && key) index.set(alias, index.has(alias) && index.get(alias) !== key ? null : key);
}

function recordedHours(total: HourTotal) {
  if (total.hours === null) return 'Hours not recorded';
  const value = quantity(total.hours, 'hr');
  if (!total.missing) return value;
  return `${value} recorded · ${total.missing} ${total.missing === 1 ? 'entry' : 'entries'} missing hours`;
}

function timecardsForEmail(cards: DailyCard[]) {
  const employeeCards = cards.filter(card => !isSubcontractorTimecard(card));
  if (!employeeCards.length) {
    const message = cards.length ? 'No employee timecards recorded.' : 'No timecards recorded.';
    return { text: ['Timecard hours', message], html: `<p><b>Timecard hours</b><br/>${message}</p>` };
  }
  const workers = new Map<string, HourTotal & { name: string }>();
  const total: HourTotal = { hours: null, missing: 0 };
  const byLogin = new Map<string, string | null>();
  const byName = new Map<string, string | null>();
  for (const card of employeeCards) {
    if (card.workerId) rememberWorker(byLogin, clean(card.workerLogin), 'id:' + card.workerId);
  }
  const entries = employeeCards.map(card => {
    const name = card.partyName?.trim() || card.party?.trim() || '';
    const login = clean(card.workerLogin);
    const key = card.workerId ? 'id:' + card.workerId : byLogin.get(login) || (login ? 'login:' + login : '');
    rememberWorker(byName, clean(name), key);
    return { card, name, key };
  });
  for (const entry of entries) {
    const { card, name } = entry;
    const key = entry.key || byName.get(clean(name)) || 'name:' + clean(name);
    const worker = workers.get(key) ?? { name: name || 'Employee name not recorded', hours: null, missing: 0 };
    if (name) worker.name = name;
    for (const subtotal of [worker, total]) {
      if (Number.isFinite(card.hours)) subtotal.hours = (subtotal.hours ?? 0) + card.hours;
      else subtotal.missing++;
    }
    workers.set(key, worker);
  }
  const people = [...workers.values()].sort((a, b) => a.name.localeCompare(b.name));
  const label = 'Project timecard total';
  const text = ['Timecard hours', ...people.map(person => person.name + ' · ' + recordedHours(person)), label + ' · ' + recordedHours(total)];
  const td = 'padding:5px 4px;border-bottom:1px solid #d6dfdc';
  const rows = people.map(person => `<tr><td style="${td}">${escape(person.name)}</td><td align="right" style="${td}">${recordedHours(person)}</td></tr>`);
  const html = `<table width="100%" cellspacing="0" style="margin:14px 0;border-collapse:collapse;font-size:15px"><caption style="text-align:left;font-weight:bold">Timecard hours</caption><tr><th scope="col" align="left" style="${td}">Employee</th><th scope="col" align="right" style="${td}">Hours</th></tr>${rows.join('')}<tr><th scope="row" align="left" style="${td}">${label}</th><td align="right" style="${td}"><b>${recordedHours(total)}</b></td></tr></table>`;
  return { text, html };
}

export function foremanJobs(person: Foreman, day: ForemanDay) {
  const email = clean(person.email);
  const ids = new Set(day.assignments.filter(a => a.employeeId === person.id).map(a => a.projectId));
  if (email) {
    for (const line of day.lines) if (clean(line.login) === email) ids.add(line.projectId);
    for (const card of day.cards) if (clean(card.login) === email || clean(card.workerLogin) === email) ids.add(card.projectId);
  }
  const projects = day.projects.filter(p => ids.has(p.id));
  if (projects.length !== ids.size) throw new Error('A report project could not be resolved.');
  return projects;
}

export function buildForemanEmail(company: string, date: string, person: Foreman, day: ForemanDay) {
  const projects = foremanJobs(person, day);
  const dateText = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(date + 'T00:00:00Z'));
  const subject = `Daily logs to review | ${dateText}`;
  const intro = projects.length
    ? `${person.firstName}, please check each employee’s hours, the quantities and the field notes for the jobs below. If anything is missing or incorrect, update the job’s Daily Log or timecards in Procore.`
    : `${person.firstName}, we found no saved project assignments or entries linked to you for this date. If you worked, please check that the job’s Daily Log and timecards are up to date in Procore.`;
  const text = [subject, '', intro];
  const blocks: string[] = [];
  const cell = 'padding:8px 4px;border-bottom:1px solid #d6dfdc;vertical-align:top';
  const right = cell + ';text-align:right';
  for (const project of projects) {
    const link = dailyLogIssueUrl(company, project.id, date);
    if (!link) throw new Error('Invalid Procore project link.');
    const lines = day.lines.filter(row => row.projectId === project.id);
    const cards = day.cards.filter(row => row.projectId === project.id);
    const timecards = timecardsForEmail(cards);
    const number = [project.number, `${lines.length} productivity ${lines.length === 1 ? 'entry' : 'entries'}`].filter(Boolean).join(' · ');
    text.push('', project.name, number, ...timecards.text);
    const rows = lines.map(row => {
      const title = row.item || 'Item description unavailable';
      const byline = [row.creator ? 'Entered by ' + row.creator : 'Submitter unavailable', row.status].filter(Boolean).join(' · ');
      const used = quantity(row.used, row.unit), delivered = quantity(row.delivered, row.unit);
      text.push(title + ' | Used ' + used + ' | Delivered ' + delivered, byline);
      if (row.notes?.trim()) text.push(row.notes.trim());
      return `<tr><td style="${cell}"><b>${escape(title)}</b><br/><span style="font-size:13px;color:#4d6468">${escape(byline)}</span>${row.notes?.trim() ? '<br/><i>' + escape(row.notes.trim()).replace(/\r?\n/g, '<br/>') + '</i>' : ''}</td><td style="${right}">${escape(used)}</td><td style="${right}">${escape(delivered)}</td></tr>`;
    });
    const details = rows.length
      ? `<table width="100%" cellspacing="0" style="border-collapse:collapse;font-size:15px"><tr><th scope="col" align="left" style="${cell}">Daily log item</th><th scope="col" style="${right}">Used</th><th scope="col" style="${right}">Delivered</th></tr>${rows.join('')}</table>`
      : '<p>No saved Productivity entries for this date.</p>';
    if (!rows.length) text.push('No saved Productivity entries for this date.');
    text.push('Review the daily log in Procore: ' + link);
    blocks.push(`<tr><td style="padding:18px 16px;border-top:1px solid #d6dfdc"><small>${escape(number)}</small><h2 style="margin:3px 0;font-size:21px">${escape(project.name)}</h2>${timecards.html}${details}<p><a href="${escape(link)}" style="color:#155755;font-weight:bold">Review the daily log in Procore</a></p></td></tr>`);
  }
  const footer = 'Source: saved Procore Productivity entries and timecards for the work date. The project link opens the full Daily Log.';
  if (projects.length) text.push('', footer);
  const html = `<table role="presentation" width="100%" cellspacing="0" style="max-width:660px;border:1px solid #d6dfdc;border-collapse:collapse;font:16px/1.45 Arial,sans-serif;color:#182f35"><tr><td bgcolor="#193c41" style="padding:20px 16px;color:#fff;border-top:4px solid #b7d26b"><small>PMC Field Operations</small><h1 style="font: bold 29px Georgia,serif;margin:7px 0">Daily logs to review</h1>${escape(dateText)}</td></tr><tr><td style="padding:16px">${escape(intro)}</td></tr>${blocks.join('')}${projects.length ? '<tr><td style="padding:12px 16px;background:#f4f7f4;font-size:13px">' + footer + '</td></tr>' : ''}</table>`;
  return { subject, html, text: text.join('\n') };
}
