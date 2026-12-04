'use client';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { canPrepareCloseoutEmail } from '@/lib/jobCloseoutEmail';

type Section = { title: string; columns: string[]; rows: string[][] };
type ForecastRow = {
  lineId: string | null;
  wbsId: string | null;
  code: string;
  description: string;
  amount: number;
  strategy: string;
};
const dollars = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const forecastTotal = (rows: ForecastRow[]) => dollars(rows.reduce((total, row) => total + row.amount, 0));
type Report = {
  issues: string[];
  aiaEvidenceIssues?: string[];
  sections: Section[];
  complete: boolean;
  cleanupCount: number;
  contractor: string;
  qboCustomerId: string;
  aiaFolders?: string[];
  forecasts?: { editable: ForecastRow[]; partial: ForecastRow[] };
  forecastResult?: { manualZeros: number; alreadyZero: number; requestedBy: string; sourceRevision: number };
};
type Project = {
  projectId: string;
  projectName: string;
  projectNumber: string;
  projectManagers: string[] | null;
  cycle: number;
  reviewedAt: string;
  officeReviewed: boolean;
  canZeroForecast?: boolean;
  run: null | {
    id: string;
    state: string;
    folder: string;
    report?: Report;
    revision: number;
    error: string;
    generatedAt: string;
    forecastRequested?: boolean;
    decidedBy: string;
    note: string;
  };
};
const endpoint = '/api/accounting/job-closeout';
const states: Record<string, string> = {
  queued: 'Queued',
  running: 'Reading sources',
  ready: 'Ready for review',
  partial: 'Needs AIA evidence',
  approved: 'Cleanup approved',
  closed: 'Signed off',
  retrying: 'Retry scheduled',
  failed: 'Source needs attention',
};
const btn =
  'rounded-md border border-slate-300 px-3 py-2 text-sm font-semibold hover:bg-slate-100 disabled:opacity-50';

async function projects(project = '', signal?: AbortSignal): Promise<Project[]> {
  const response = await fetch(endpoint + (project ? '?project=' + encodeURIComponent(project) : ''), {
    cache: 'no-store',
    signal,
  });
  const body = await response.json();
  if (!response.ok) throw Error(body.error || 'Closeout data unavailable.');
  return body.projects;
}

function projectManagerLabel(names: string[] | null) {
  if (!names) return 'PM unavailable';
  if (!names.length) return 'No PM assigned';
  return (names.length === 1 ? 'PM · ' : 'PMs · ') + names.join(', ');
}

function CloseoutEmail({ job }: { job: Project }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [loading, setLoading] = useState(false), [feedback, setFeedback] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  async function prepare() {
    setLoading(true);
    setFeedback('');
    try {
      const query = new URLSearchParams({ project: job.projectId, run: job.run.id, view: 'email' });
      const response = await fetch(endpoint + '?' + query, { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok || typeof body.overview !== 'string') throw Error(body.error || 'Unable to prepare the overview.');
      setDraft(body.overview);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Unable to prepare the overview.');
    } finally {
      setLoading(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(draft);
      setFeedback('Overview copied.');
    } catch {
      field.current?.focus();
      field.current?.select();
      setFeedback('Overview selected. Use your device’s Copy command.');
    }
  }
  return (
    <section className="space-y-3 rounded-lg border bg-white p-4 text-slate-900">
      <h3 className="font-semibold">Internal closeout email</h3>
      {draft === null ? (
        <button className={btn} disabled={loading} onClick={prepare}>
          {loading ? 'Preparing overview…' : 'Prepare email overview'}
        </button>
      ) : (
        <>
          <label htmlFor="closeout-email" className="block text-sm">Edit the subject, figures, or notable mentions for your email.</label>
          <textarea id="closeout-email" ref={field} value={draft} rows={16}
            className="block w-full rounded-md border p-3 text-sm leading-6"
            onChange={e => { setDraft(e.target.value); setFeedback(''); }} />
          <button className={btn} disabled={!draft.trim()} onClick={copy}>Copy overview</button>
        </>
      )}
      {feedback && <p role="status" className="text-sm">{feedback}</p>}
    </section>
  );
}

function Review({ job, reload }: { job: Project; reload: () => void }) {
  const run = job.run,
    report = run?.report;
  const [folder, setFolder] = useState(run?.folder || ''),
    [note, setNote] = useState(''),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  async function save(action: string) {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action,
          cycle: job.cycle,
          projectId: job.projectId,
          runId: run?.id ?? null,
          folder,
          note,
        }),
      });
      if (!response.ok) throw Error((await response.json()).error);
      setMessage(
        action === 'refresh'
          ? 'Refresh queued.'
          : action === 'zeroForecast'
            ? 'Procore forecast update queued.'
            : 'Decision saved.',
      );
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Unable to save.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="min-w-0 space-y-5">
      <header>
        <h2 className="text-2xl font-semibold">{job.projectName}</h2>
        <p className="text-sm font-medium">{projectManagerLabel(job.projectManagers)}</p>
        <p className="text-sm text-slate-600">
          {job.projectNumber} · PM reviewed {new Date(job.reviewedAt).toLocaleDateString()} ·{' '}
          {states[run?.state] || 'Waiting for desktop'}
        </p>
        {run?.generatedAt && (
          <p className="text-sm">
            Report {run.revision} · {new Date(run.generatedAt).toLocaleString()} · {report?.contractor} · QBO
            project {report?.qboCustomerId}
          </p>
        )}
      </header>
      <div className="rounded-lg border p-4">
        <label className="block text-sm font-semibold" htmlFor="folder">
          AIA project folder
        </label>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            id="folder"
            className="min-w-48 flex-1 rounded border p-2 text-sm"
            placeholder="Paste the full folder path or Contractor / Completed / Project"
            value={folder}
            onChange={(e) => setFolder(e.target.value)}
          />
          <button className={btn} disabled={busy} onClick={() => save('refresh')}>
            Refresh from sources
          </button>
        </div>
        {run?.error && (
          <p role="alert" className="mt-2 text-red-800">
            {run.error}
          </p>
        )}
        {!!report?.aiaFolders?.length && (
          <p className="mt-2 text-sm"><strong>Billing folders in this report</strong> {report.aiaFolders.join(' · ')}</p>
        )}
        {run?.state === 'partial' && report && (
          <div className="mt-3 text-sm" role="status">
            <strong>AIA evidence needed</strong>
            {report.aiaEvidenceIssues?.length ? (
              <ul className="mt-1 list-disc pl-5">
                {report.aiaEvidenceIssues.map((issue, i) => (
                  <li key={i}>{issue}</li>
                ))}
              </ul>
            ) : (
              <p>
                <a className="underline" href="#office-review">
                  See the source issues in Office review.
                </a>
              </p>
            )}
          </div>
        )}
      </div>
      {message && <p role="status">{message}</p>}
      {run?.forecastRequested && (
        <p role="status">
          Forecast update {states[run.state]?.toLowerCase()}. The desktop verifies the amounts in Procore before
          saving the report.
        </p>
      )}
      {report && (
        <>
          {canPrepareCloseoutEmail(run.state, report) ? <CloseoutEmail job={job} /> : (
            <p className="text-sm text-slate-600">The internal closeout email is available after signoff, or for preview once a refreshed report shows complete evidence, zero forecasts and no proposed cleanup.</p>
          )}
          <section className="rounded-lg border bg-white p-4 text-slate-900">
            <h3 className="font-semibold">Forecast to Complete</h3>
            {report.forecastResult && (
              <p className="mt-2 text-sm" role="status">
                Verified {report.forecastResult.manualZeros} rows at lump sum $0.00 in Procore.
                {report.forecastResult.alreadyZero > 0 &&
                  ' Already zero using another method: ' + report.forecastResult.alreadyZero + '.'}{' '}
                Requested by {report.forecastResult.requestedBy} on report {report.forecastResult.sourceRevision}.
              </p>
            )}
            {!report.forecasts ? (
              <p className="mt-2 text-sm">Select Refresh from sources to load the current forecast rows.</p>
            ) : (
              <>
                {report.forecasts.editable.length ? (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-sm font-medium">
                      Review {report.forecasts.editable.length} editable rows totaling{' '}
                      {forecastTotal(report.forecasts.editable)}
                    </summary>
                    <ul className="my-2 space-y-1 text-sm tabular-nums">
                      {report.forecasts.editable.map((r) => (
                        <li key={r.lineId}>
                          {r.code} · {r.description} · {r.strategy} · {dollars(r.amount)}
                        </li>
                      ))}
                    </ul>
                    {job.canZeroForecast && ['ready', 'approved', 'partial'].includes(run.state) && (
                      <>
                        <p className="my-2 text-sm">
                          Approving sets the listed forecasts to Lump Sum Manual Entry at $0.00 in Procore. Rows
                          already at zero are skipped.
                        </p>
                        <button className={btn} disabled={busy} onClick={() => save('zeroForecast')}>
                          Approve and zero Forecast to Complete
                        </button>
                      </>
                    )}
                  </details>
                ) : (
                  <p className="mt-2 text-sm">All editable budget rows have a $0.00 forecast.</p>
                )}
                {report.forecasts.partial.length > 0 && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-sm font-medium">
                      {report.forecasts.partial.length} unbudgeted rows totaling{' '}
                      {forecastTotal(report.forecasts.partial)} require review in Procore
                    </summary>
                    <ul className="mt-2 space-y-1 text-sm tabular-nums">
                      {report.forecasts.partial.map((r, i) => (
                        <li key={i}>
                          {r.code || 'No budget code'} · {r.description} · {dollars(r.amount)}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
          </section>
          {report.sections.map((s, i) => (
            <details key={s.title} open={i < 2} className="rounded-lg border bg-white px-4 py-3 text-slate-900">
              <summary className="cursor-pointer font-semibold">{s.title}</summary>
              {s.rows.length ? (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-sm tabular-nums">
                    <thead>
                      <tr>
                        {s.columns.map((c) => (
                          <th className="border-b p-2 text-slate-600" key={c}>
                            {c}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {s.rows.map((r, j) => (
                        <tr key={j} className="border-b border-slate-100">
                          {r.map((v, k) => (
                            <td className="p-2 align-top" key={k}>
                              {v}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="mt-2 text-sm">None identified.</p>
              )}
            </details>
          ))}
          <section id="office-review" className="rounded-lg border p-4">
            <h3 className="font-semibold">Office review</h3>
            {report.issues.length ? (
              <ul className="my-3 list-disc space-y-1 pl-5 text-sm">
                {report.issues.map((v, i) => (
                  <li key={i}>{v}</li>
                ))}
              </ul>
            ) : (
              <p>All comparisons match.</p>
            )}
            {run.decidedBy && (
              <p>
                Recorded by {run.decidedBy}. {run.note}
              </p>
            )}
            {run.state === 'ready' && (
              <>
                <label className="block text-sm font-medium" htmlFor="decision">
                  Review note {report.issues.length > 0 && !report.cleanupCount ? '(required for exceptions)' : ''}
                </label>
                <textarea
                  id="decision"
                  value={note}
                  maxLength={2000}
                  onChange={(e) => setNote(e.target.value)}
                  className="my-2 block w-full rounded border p-2"
                />
                <button
                  className={btn}
                  disabled={busy || (!report.cleanupCount && report.issues.length > 0 && !note.trim())}
                  onClick={() => save(report.cleanupCount ? 'approve' : 'close')}
                >
                  {report.cleanupCount ? 'Approve proposed cleanup' : 'Sign off closeout'}
                </button>
              </>
            )}
            {run.state === 'approved' && (
              <p>Apply the approved rows in Procore and refresh to verify the changes.</p>
            )}
          </section>
        </>
      )}
    </article>
  );
}
export default function JobCloseoutPage() {
  const [queue, setQueue] = useState<Project[]>([]),
    [preferredProject, setPreferredProject] = useState(''),
    [hideOfficeReviewed, setHideOfficeReviewed] = useState(false),
    [job, setJob] = useState<Project>(null),
    [error, setError] = useState(''),
    [tick, setTick] = useState(0),
    [loaded, setLoaded] = useState(false);
  const visibleJobs = hideOfficeReviewed ? queue.filter((row) => !row.officeReviewed) : queue;
  const selected = visibleJobs.some((row) => row.projectId === preferredProject)
    ? preferredProject
    : visibleJobs[0]?.projectId || '';
  const reload = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    const timer = setInterval(reload, 60000);
    const refreshOnReturn = () => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', refreshOnReturn);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshOnReturn);
    };
  }, [reload]);
  useEffect(() => {
    const abort = new AbortController();
    projects('', abort.signal)
      .then((rows) => {
        setQueue(rows);
        setLoaded(true);
        setError('');
        setPreferredProject(
          (prev) =>
            rows.find((r) => r.projectId === (prev || new URLSearchParams(window.location.search).get('project')))
              ?.projectId ||
            rows[0]?.projectId ||
            '',
        );
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [tick]);
  useEffect(() => {
    const abort = new AbortController();
    if (selected)
      projects(selected, abort.signal)
        .then((rows) => setJob(rows[0] ?? null))
        .catch((e) => {
          if (!abort.signal.aborted) setError(e.message);
        });
    return () => abort.abort();
  }, [selected, tick]);
  return (
    <main className="mx-auto max-w-7xl space-y-5 p-5 md:p-8">
      <header className="flex items-baseline justify-between">
        <h1 className="text-3xl font-bold">Job closeout</h1>
        <Link className="underline" href="/help/job-closeout">
          Help
        </Link>
      </header>
      {error && (
        <p role="alert">
          {error}{' '}
          <button className={btn} onClick={reload}>
            Reload
          </button>
        </p>
      )}
      <div className="grid items-start gap-6 md:grid-cols-[16rem_minmax(0,1fr)]">
        <aside>
          <h2 className="mb-2 font-semibold">PM-reviewed jobs</h2>
          {queue.length > 0 && (
            <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" checked={hideOfficeReviewed} onChange={(e) => setHideOfficeReviewed(e.target.checked)} />
              Hide office reviewed
            </label>
          )}
          {!queue.length && <p>{loaded ? 'No PM-reviewed jobs.' : 'Loading jobs…'}</p>}
          {queue.length > 0 && !visibleJobs.length && <p>All listed jobs are office reviewed.</p>}
          {visibleJobs.map((r) => (
            <button
              key={r.projectId}
              onClick={() => setPreferredProject(r.projectId)}
              aria-pressed={selected === r.projectId}
              className={
                'mb-1 block w-full rounded border p-2 text-left ' +
                (r.officeReviewed
                  ? 'border-emerald-400 bg-emerald-50 text-emerald-950 aria-pressed:border-emerald-800 aria-pressed:bg-emerald-800 aria-pressed:text-white'
                  : 'aria-pressed:border-slate-800 aria-pressed:bg-slate-800 aria-pressed:text-white')
              }
            >
              <span className="block font-medium">{r.projectName}</span>
              <span className="block text-sm">{projectManagerLabel(r.projectManagers)}</span>
              {r.officeReviewed && <span className="block text-xs font-semibold">✓ Office reviewed</span>}
              <span className="text-xs">{states[r.run?.state] || 'Waiting for desktop'}</span>
            </button>
          ))}
        </aside>
        {selected && job?.projectId === selected ? (
          <Review key={[job.projectId, job.run?.id, job.run?.state].join('/')} job={job} reload={reload} />
        ) : (
          selected && <p>Loading review…</p>
        )}
      </div>
    </main>
  );
}
