'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { BANQUET_GAMES, VOTING_CATEGORIES, VOTING_PAYOUTS, rankVotingResults } from '@/lib/banquetBucks';
import { useBanquetBucks } from '../useBanquetBucks';

const button = 'rounded-lg border border-slate-300 bg-white px-4 py-2 text-center text-sm font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-40';
const categoryLabel = (category: string) => category === 'mvp' ? 'MVP (Most Valuable Player)' : BANQUET_GAMES.find(game => game.key === category)?.label ?? category;

export default function BanquetVotingPage() {
  const { year, state, loading, saving, error, message, reload, run } = useBanquetBucks();
  const [showResults, setShowResults] = useState(false);
  const participants = useMemo(() => state?.participants ?? [], [state]);
  const results = useMemo(() => rankVotingResults(participants), [participants]);
  const totalVotes = participants.reduce((sum, participant) => sum + Object.values(participant.votes).reduce((total, count) => total + (count || 0), 0), 0);

  return <main className="mx-auto max-w-[1400px] space-y-4 p-3 text-slate-900 sm:p-6">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><p className="mb-1 text-xs font-bold uppercase tracking-[0.18em] text-purple-700">Company banquet {year}</p>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Banquet award voting</h1>
        <p className="mt-1 text-sm text-slate-600">{totalVotes} votes recorded. Top five in each category win {VOTING_PAYOUTS.join(', ')} bucks; ties share a place.</p></div>
      <div className="flex flex-wrap gap-2">
        <Link href={`/banquet-bucks?year=${year}`} className={button}>← Auction</Link>
        <Link href="/help/banquet-bucks" className={button}>Info / Help</Link>
        <button className={button} onClick={() => void reload()} disabled={loading || saving}>{loading ? 'Loading…' : 'Refresh'}</button>
        <button className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white hover:bg-purple-700 disabled:opacity-40" disabled={!totalVotes}
          onClick={() => setShowResults(value => !value)}>{showResults ? 'Hide results' : '🏆 Show results'}</button>
        <button className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-40" disabled={saving || !totalVotes}
          onClick={() => { if (confirm(`Clear all ${year} votes? This cannot be undone.`)) void run({ type: 'resetVotes' }); }}>Reset votes</button>
      </div>
    </header>

    <div aria-live="polite" className="min-h-[1.5rem] text-sm">
      {error ? <p role="alert" className="font-semibold text-rose-700">{error}</p> : message ? <p className="text-emerald-700">{message}</p> : saving ? <p className="text-slate-500">Saving…</p> : null}
    </div>

    {showResults && <section aria-label="Voting results" className="space-y-3 rounded-xl border border-purple-200 bg-purple-50 p-4">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
        {VOTING_CATEGORIES.map(category => <div key={category} className="rounded-lg bg-white p-3 shadow-sm">
          <h2 className="mb-2 text-sm font-bold text-purple-900">{categoryLabel(category)}</h2>
          {results[category].length ? <ol className="space-y-1 text-sm">{results[category].map(result =>
            <li key={result.participantId} className="flex justify-between gap-2"><span>{result.rank}. {result.name}</span>
              <span className="whitespace-nowrap text-slate-600">{result.votes} · <strong className="text-emerald-700">{result.bucks}</strong></span></li>)}</ol>
            : <p className="text-sm text-slate-500">No votes yet.</p>}
        </div>)}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-40" disabled={saving}
          onClick={() => { if (confirm('Apply these results to the auction? Each category with votes is set to exactly these winners and amounts; applying again does not double-count.')) void run({ type: 'transferVotes' }); }}>
          ➡️ Apply results to auction</button>
        <p className="text-xs text-purple-900">Categories without votes are left unchanged. Results update automatically as votes change.</p>
      </div>
    </section>}

    <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <table className="w-full min-w-[900px] border-collapse text-sm">
        <thead className="sticky top-0 z-10 bg-slate-100 text-xs uppercase tracking-wide text-slate-600">
          <tr><th className="px-3 py-2 text-left">Employee</th>{VOTING_CATEGORIES.map(category => <th key={category} className="px-2 py-2 text-center">{categoryLabel(category)}</th>)}</tr>
        </thead>
        <tbody>
          {participants.map(participant => <tr key={participant.id} className="border-t border-slate-100 hover:bg-slate-50">
            <td className="px-3 py-2 font-semibold">{participant.name}</td>
            {VOTING_CATEGORIES.map(category => {
              const count = participant.votes[category] || 0;
              return <td key={category} className="px-2 py-2"><div className="flex items-center justify-center gap-2">
                <button aria-label={`Remove a ${categoryLabel(category)} vote for ${participant.name}`} disabled={saving || !count}
                  className="h-8 w-8 rounded-full bg-slate-200 text-lg font-bold text-slate-700 hover:bg-slate-300 disabled:opacity-30"
                  onClick={() => void run({ type: 'vote', participantId: participant.id, category, delta: -1 })}>−</button>
                <span className="w-8 text-center text-lg font-bold tabular-nums">{count}</span>
                <button aria-label={`Add a ${categoryLabel(category)} vote for ${participant.name}`} disabled={saving}
                  className="h-8 w-8 rounded-full bg-purple-600 text-lg font-bold text-white hover:bg-purple-700 disabled:opacity-30"
                  onClick={() => void run({ type: 'vote', participantId: participant.id, category, delta: 1 })}>+</button>
              </div></td>;
            })}
          </tr>)}
          {!participants.length && <tr><td colSpan={1 + VOTING_CATEGORIES.length} className="px-3 py-8 text-center text-slate-500">
            {loading ? 'Loading…' : <>No participants for {year} yet. Load the employee file on the <Link className="text-indigo-700 underline" href={`/banquet-bucks?year=${year}`}>auction page</Link> first.</>}</td></tr>}
        </tbody>
      </table>
    </div>
  </main>;
}
