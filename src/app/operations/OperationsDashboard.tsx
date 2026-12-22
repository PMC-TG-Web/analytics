'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { summarizeOperations, type OperationsDay, type OperationsReport } from '@/lib/operationsSummary';
import s from './operations.module.css';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const cash = (n: number | null) => n == null ? '—' : usd.format(n);
const pct = (n: number | null, digits = 1) => n == null ? '—' : (100 * n).toFixed(digits) + '%';
const dayLabel = (date: string) => new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', weekday: 'short' });
const stamp = (date: string) => date ? new Date(date).toLocaleString('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
}) + ' ET' : 'Unavailable';
const offset = (date: string, n: number) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
const colors = ['#176c68', '#5485bb', '#dfa044', '#9a81be', '#77848e'];
type Summary = ReturnType<typeof summarizeOperations>;

function Totals({ totals: t }: { totals: Summary }) {
  const groups = Object.entries(t.groups).map(([name, amount], i) => ({ name, amount, color: colors[i] }));
  return <>
    <section aria-label="Included totals" className={s.metrics}>
      <div className={s.hero}><span>Estimated GP%</span>
        <strong className={t.profit < 0 ? s.loss : ''}>{pct(t.margin)}</strong>
        <small>{!t.count ? 'No complete job-days' : !t.revenue ? 'No earned revenue' : 'Gross profit ÷ earned revenue'}</small>
      </div>
      <div><span>Earned revenue</span><strong>{cash(t.revenue)}</strong><small>Concrete and rebar progress</small></div>
      <div><span>Direct cost</span><strong>{cash(t.cost)}</strong><small>Priced field entries</small></div>
      <div><span>Gross profit</span><strong className={t.profit < 0 ? s.negative : s.positive}>{cash(t.profit)}</strong><small>Earned revenue less direct cost</small></div>
    </section>
    {t.count > 0 && <section className={s.mix} aria-label="Cost breakdown">
      <div className={s.mixMain}>
        <div className={s.titleLine}><h2>Direct costs</h2><span>{number.format(t.concrete)} CY concrete · {number.format(t.hours)} labor hours</span></div>
        <div className={s.bar} aria-hidden>{groups.map(g => g.amount > 0 && <div key={g.name} style={{ flex: g.amount, background: g.color }}/>)}</div>
        <div className={s.legend}>{groups.map(g => <span key={g.name}><i style={{ background: g.color }}/>{g.name} <b>{cash(g.amount)}</b></span>)}</div>
      </div>
      <div className={s.rates}><b>Labor pricing</b>
        <span>{number.format(t.employeeHours)} h at employee rates</span>
        <span>{number.format(t.cardHours - t.employeeHours)} timecard h at standard rates</span>
        <span>{number.format(t.hours - t.cardHours)} crew log h at standard rates</span>
      </div>
    </section>}
  </>;
}

function DayDetail({ day, byDate }: { day: OperationsDay; byDate: boolean }) {
  return <article className={s.detail}>
    <div>
      <h3>{byDate ? day.projectName : dayLabel(day.date)}</h3>
      {day.issues.map(issue => <p key={issue} className={s.issue}>{issue} · Excluded</p>)}
      {day.notes.map(note => <p key={note} className={s.note}>{note}</p>)}
      <p>{day.basis} with approved changes <b>{cash(day.sold)}</b>{day.changes !== 0 && <> (includes {cash(day.changes)})</>}</p>
      {day.progress.map(p => <p key={p.category}>{p.category === 'concrete' ? 'Concrete' : 'Rebar'} ({pct(p.weight, 0)} weight) <b>{pct(p.before, 2)} → {pct(p.after, 2)}</b></p>)}
      <p>Progress <b>{pct(day.start, 2)} → {pct(day.end, 2)}</b> · Earned <b>{cash(day.revenue)}</b></p>
      {day.hours > 0 && <p>Timecards {number.format(day.cardHours)} h ({number.format(day.employeeHours)} h at employee rates) · Crew logs {number.format(day.hours - day.cardHours)} h</p>}
    </div>
    <div>
      <div className={s.titleLine}><b>{day.issues.length ? 'Known costs' : 'Direct cost'}</b><b>{cash(day.cost)}</b></div>
      {day.lines.map((line, i) => <div className={s.item} key={i}>
        <span>{line.description}<small>{number.format(line.quantity)} {line.unit} · {line.source}</small></span>
        <b>{line.source === 'Incomplete' && !line.amount ? '—' : cash(line.amount)}</b>
      </div>)}
    </div>
  </article>;
}

function Results({ report }: { report: OperationsReport }) {
  const [project, setProject] = useState('');
  const [view, setView] = useState('By job');
  const jobs = [...new Map(report.days.map(d => [d.projectId, d])).values()].sort((a, b) => a.projectName.localeCompare(b.projectName));
  const rows = report.days.filter(d => !project || d.projectId === project);
  const t = summarizeOperations(rows);
  const byDate = view === 'By day', review = view === 'Review';
  const flagged = rows.filter(d => d.issues.length || d.notes.length);
  const grouped = new Map<string, OperationsDay[]>();
  for (const day of review ? flagged : rows) {
    const key = byDate ? day.date : day.projectId;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(day);
  }
  const groups = [...grouped].map(([key, days]) => ({ key, days, stats: summarizeOperations(days) }))
    .sort((a, b) => byDate ? b.key.localeCompare(a.key) : (a.stats.profit ?? Infinity) - (b.stats.profit ?? Infinity));
  const period = report.from === report.through ? dayLabel(report.from) : dayLabel(report.from) + ' – ' + dayLabel(report.through);
  return <>
    <div className={s.scope}>
      <div><h2>{period}</h2><span>{t.count} of {rows.length} job-days included</span></div>
      <select aria-label="Project" value={project} onChange={e => setProject(e.target.value)}>
        <option value="">All jobs ({jobs.length})</option>
        {jobs.map(j => <option key={j.projectId} value={j.projectId}>{j.projectNumber} {j.projectName}</option>)}
      </select>
    </div>
    {t.excluded > 0 && <p className={s.warning}>{t.excluded} excluded · {cash(t.excludedCost)} in known costs left out of totals. <button onClick={() => setView('Review')}>Review missing inputs</button></p>}
    {(!report.catalogAt || Date.parse(report.loadedAt) - Date.parse(report.catalogAt) > 86400000) && <p className={s.warning}>
      {report.catalogAt ? 'Saved catalog prices are over 24 hours old.' : 'Catalog unavailable. Only other saved prices can be used.'}
    </p>}
    <Totals totals={t}/>
    <section className={s.table}>
      <div className={s.tableHead}>
        <h2>{review ? 'Items to review' : byDate ? 'Daily performance' : 'Job performance'}</h2>
        <div className={s.switches}>{['By job', 'By day', 'Review'].map(v => <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>
          {v}{v === 'Review' ? ' (' + flagged.length + ')' : ''}
        </button>)}</div>
      </div>
      {review && <p className={s.explain}>Only flagged job-days appear below. Notes stay in the totals. Excluded entries do not.</p>}
      {!groups.length ? <p className={s.explain}>No flagged entries for this selection.</p> : <>
        <div className={s.headings}><span>{byDate ? 'Work date' : 'Project'}</span><span>Hours</span><span>CY</span><span>Earned</span><span>Cost</span><span>Gross profit</span><span>GP%</span></div>
        {groups.map(({ key, days, stats }) => {
          const d = days[0];
          const notes = days.filter(x => x.notes.length).length;
          return <details key={view + key} className={s.row} open={review || undefined}>
            <summary>
              <div className={s.job}><span>{byDate ? dayLabel(d.date) : d.projectName}</span>
                <small>{!byDate && d.projectNumber && d.projectNumber + ' · '}{days.length} {byDate ? days.length === 1 ? 'job' : 'jobs' : days.length === 1 ? 'day' : 'days'}
                  {stats.excluded > 0 && <b className={s.issue}> · {stats.excluded} excluded</b>}
                  {notes > 0 && <b className={s.note}> · {notes} with notes</b>}
                  {stats.count > 0 && !stats.revenue && <b> · No progress earned</b>}
                </small>
              </div>
              <span data-label="Hours">{stats.count ? number.format(stats.hours) : '—'}</span>
              <span data-label="CY">{stats.count ? number.format(stats.concrete) : '—'}</span>
              <span data-label="Earned">{cash(stats.revenue)}</span>
              <span data-label="Cost">{cash(stats.cost)}</span>
              <strong data-label="Gross profit" className={stats.profit < 0 ? s.negative : ''}>{cash(stats.profit)}</strong>
              <strong data-label="GP%" className={stats.margin < 0 ? s.negative : s.positive}>{pct(stats.margin)}</strong>
            </summary>
            {days.map(day => <DayDetail key={day.date + day.projectId} day={day} byDate={byDate}/>)}
          </details>;
        })}
      </>}
    </section>
    <p className={s.footer}>Latest entry update {stamp(report.latestEntryAt)} · Cost Catalog {stamp(report.catalogAt)} · Loaded {stamp(report.loadedAt)}</p>
  </>;
}

export default function OperationsDashboard({ today }: { today: string }) {
  const yesterday = offset(today, -1);
  const shortcuts = [
    { label: 'Yesterday', from: yesterday, through: yesterday },
    { label: 'Today', from: today, through: today },
    { label: 'Last 7 days', from: offset(today, -6), through: today },
    { label: 'Month to date', from: today.slice(0, 8) + '01', through: today },
  ];
  const [from, setFrom] = useState(yesterday), [through, setThrough] = useState(yesterday);
  const [request, setRequest] = useState({ from: yesterday, through: yesterday });
  const [report, setReport] = useState<OperationsReport | null>(null);
  const [error, setError] = useState('');
  function load(start: string, end: string) {
    setFrom(start); setThrough(end); setError(''); setReport(null);
    setRequest({ from: start, through: end });
  }
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams(request);
    fetch('/api/operations?' + params, { cache: 'no-store', signal: controller.signal }).then(async response => {
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.days)) throw new Error(data.error || 'Unable to read Operations.');
      if (!controller.signal.aborted) setReport(data);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof SyntaxError ? 'Unable to read Operations. Check your sign-in and refresh.' : err.message);
    });
    return () => controller.abort();
  }, [request]);
  const changed = from !== request.from || through !== request.through;
  return <main className={s.page}>
    <div className={s.wrap}>
      <Link className={s.home} href="/">← Home</Link>
      <header className={s.header}>
        <div><h1>Concrete operations</h1><p>Daily gross margin from concrete and rebar progress. Field estimates only.</p></div>
        <details className={s.method}>
          <summary>How GP% works</summary>
          <p>Sold value × the change in progress gives earned revenue. Concrete and rebar split the weight equally when both are planned. Each stops earning at 100%.</p>
          <p>Subtract the day’s direct costs and divide by earned revenue. A dash means there is no positive revenue or the data is incomplete. <Link href="/help/operations">See calculation details</Link></p>
        </details>
      </header>
      <form className={s.controls} onSubmit={e => { e.preventDefault(); load(from, through); }}>
        <div className={s.switches}>{shortcuts.map(x => <button type="button" key={x.label} aria-pressed={x.from === from && x.through === through} onClick={() => load(x.from, x.through)}>{x.label}</button>)}</div>
        <div className={s.dates}>
          <label>From<input required type="date" value={from} onChange={e => setFrom(e.target.value)}/></label>
          <label>Through<input required type="date" value={through} onChange={e => setThrough(e.target.value)}/></label>
          <button type="submit">{changed ? 'Apply' : 'Refresh'}</button>
        </div>
      </form>
      {changed ? <p className={s.empty}>Apply your dates to load up to 31 days.</p>
        : error ? <p className={s.warning} role="alert">{error}</p>
        : !report ? <p className={s.empty} role="status">Checking saved field logs, estimates and prices…</p>
        : !report.days.length ? <p className={s.empty}>No hours or quantities used for these dates. Try Last 7 days or check the field sync.</p>
        : <Results report={report}/>}
      <p className={s.footer}>Prep costs count on the day worked. Use a longer period to include the pour. Only logged activity is shown, and prices reflect the latest saved data.</p>
    </div>
  </main>;
}
