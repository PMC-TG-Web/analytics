'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { BANQUET_GAMES, VOTING_CATEGORIES, VOTING_PAYOUTS, rankVotingResults } from '@/lib/banquetBucks';
import styles from '../BanquetBucks.module.css';
import BanquetConnection from '../BanquetConnection';
import { useBanquetBucks } from '../useBanquetBucks';

const categoryLabel = (category: string) => category === 'mvp' ? 'MVP' : BANQUET_GAMES.find(game => game.key === category)?.label ?? category;

export default function BanquetVotingPage() {
  const { year, state, loading, saving, error, message, reload, run, connection, onlineOnly } = useBanquetBucks();
  const [showResults, setShowResults] = useState(false);
  const resultsDialog = useRef<HTMLDialogElement>(null);
  const participants = useMemo(() => state?.participants ?? [], [state]);
  const results = useMemo(() => rankVotingResults(participants), [participants]);
  const totalVotes = participants.reduce((sum, participant) => sum + Object.values(participant.votes).reduce((total, count) => total + (count || 0), 0), 0);

  useEffect(() => {
    if (showResults && !resultsDialog.current?.open) resultsDialog.current?.showModal();
  }, [showResults]);

  const closeResults = () => {
    resultsDialog.current?.close();
    setShowResults(false);
  };

  return <main data-banquet-page className={styles.page}>
    <div className={styles.container}>
    <header className={styles.heading}>
      <div className={styles.headingText}>
        <h1>🗳️ Banquet Awards Voting</h1>
        <p className={styles.summary}>Banquet {year} · {totalVotes} votes recorded · Top five win {VOTING_PAYOUTS.join(', ')} bucks; ties share a place</p>
        <BanquetConnection {...connection} />
      </div>
    </header>

    <div className={styles.toolbar}>
      <Link href={`/banquet-bucks?year=${year}`} className={`${styles.button} ${styles.blue}`}>← Back to Points Table</Link>
      <button className={`${styles.button} ${styles.purple}`} disabled={!totalVotes}
        onClick={() => setShowResults(true)}>✓ Done - Show Results</button>
      <button className={`${styles.button} ${styles.red}`} disabled={saving || !totalVotes || !onlineOnly}
        onClick={() => { if (confirm(`Reset all ${year} votes? This cannot be undone.`)) void run({ type: 'resetVotes' }); }}>Reset All Votes</button>
      <Link href="/help/banquet-bucks" className={`${styles.button} ${styles.blue}`}>Info / Help</Link>
      <button className={`${styles.button} ${styles.green}`} onClick={() => void reload()} disabled={loading || saving}>{loading ? 'Refreshing…' : 'Refresh'}</button>
    </div>

    <div aria-live="polite" className={styles.status}>
      {error ? <p role="alert" className={styles.error}>{error}</p> : message ? <p className={styles.success}>{message}</p> : saving ? <p>Saving…</p> : null}
    </div>

    <dialog ref={resultsDialog} className={styles.modal} aria-labelledby="banquet-voting-results-title"
      onClose={() => setShowResults(false)}
      onCancel={event => { event.preventDefault(); closeResults(); }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); closeResults(); }
      }}
      onClick={event => { if (event.target === resultsDialog.current) closeResults(); }}>
      <div className={styles.modalHeader}>
        <h2 id="banquet-voting-results-title">🏆 Voting Results - Top 5 Per Category</h2>
        <button type="button" className={styles.closeButton} aria-label="Close voting results" autoFocus onClick={closeResults}>×</button>
      </div>
      <button className={`${styles.button} ${styles.green} ${styles.transferButton}`} disabled={saving || !onlineOnly}
        onClick={() => { if (confirm('Apply these results to the auction? Each category with votes is set to exactly these winners and amounts; applying again does not double-count.')) void run({ type: 'transferVotes' }); }}>
        ✅ Transfer Bucks to Auction Page</button>
      <div className={styles.resultsGrid}>
        {VOTING_CATEGORIES.map(category => <div key={category} className={styles.resultCategory}>
          <h3>{categoryLabel(category)}</h3>
          {results[category].length ? <ol className={styles.resultList}>{results[category].map(result =>
            <li key={result.participantId}>
              <strong>{result.rank}. {result.name}</strong>
              <span> — {result.votes} {result.votes === 1 ? 'vote' : 'votes'} · <strong className={styles.bucks}>💰 {result.bucks} bucks</strong></span>
            </li>)}</ol>
            : <p>No votes yet.</p>}
        </div>)}
      </div>
      <p className={styles.helpText}>Categories without votes are left unchanged. Results update automatically as votes change.</p>
    </dialog>

    <section className={styles.section} aria-label="Employee award votes">
      {!participants.length ? <div className={styles.emptyState} role="status">
        {loading ? 'Loading the employee list…' : <>No employees loaded for {year}. Upload the employee file on the <Link className="text-indigo-700 underline" href={`/banquet-bucks?year=${year}`}>auction page</Link> first.</>}
      </div> :
      <div className={styles.tableScroll}>
      <table className={`${styles.table} ${styles.voteTable}`}>
        <thead>
          <tr><th>Employee Name</th>{VOTING_CATEGORIES.map(category => <th key={category}>{categoryLabel(category)}</th>)}</tr>
        </thead>
        <tbody>
          {participants.map(participant => <tr key={participant.id} className="border-t border-slate-100 hover:bg-slate-50">
            <td className={styles.voteName}>{participant.name}</td>
            {VOTING_CATEGORIES.map(category => {
              const count = participant.votes[category] || 0;
              return <td key={category} className={styles.voteCell}><div className={styles.voteCounter}>
                <button aria-label={`Remove a ${categoryLabel(category)} vote for ${participant.name}`} disabled={saving || !count}
                  className={styles.voteButton}
                  onClick={() => void run({ type: 'vote', participantId: participant.id, category, delta: -1 })}>−</button>
                <span className={styles.voteCount}>{count}</span>
                <button aria-label={`Add a ${categoryLabel(category)} vote for ${participant.name}`} disabled={saving}
                  className={styles.voteButton}
                  onClick={() => void run({ type: 'vote', participantId: participant.id, category, delta: 1 })}>+</button>
              </div></td>;
            })}
          </tr>)}
        </tbody>
      </table>
      </div>
      }
    </section>
    </div>
  </main>;
}
