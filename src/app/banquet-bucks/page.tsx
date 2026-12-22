'use client';

import Link from 'next/link';
import { useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  BANQUET_GAMES, banquetExportRows, currentBanquetYear, formatHireDate, parseParticipantInput, type EmployeeFileResult,
} from '@/lib/banquetBucks';
import { readBanquetEmployeeFile } from '@/lib/banquetEmployeeUpload';
import AmountButton from './AmountButton';
import BanquetConnection from './BanquetConnection';
import FullscreenButton from './FullscreenButton';
import ProjectorBalances from './ProjectorBalances';
import WinnerAnnouncement from './WinnerAnnouncement';
import styles from './BanquetBucks.module.css';
import { useBanquetBucks } from './useBanquetBucks';

export default function BanquetBucksPage() {
  const { year, setYear, state, loading, saving, error, message, setError, reload, run, connection, onlineOnly } = useBanquetBucks();
  const pageRef = useRef<HTMLElement>(null);
  const [search, setSearch] = useState('');
  const [projectorView, setProjectorView] = useState(false);
  const [readingFile, setReadingFile] = useState('');
  const [review, setReview] = useState<(EmployeeFileResult & { filename: string; year: number }) | null>(null);
  const [newParticipant, setNewParticipant] = useState({ name: '', hireDate: '', yearsEmployed: '', bucks: '' });

  const participants = useMemo(() => state?.participants ?? [], [state]);
  const sortedParticipants = useMemo(() => [...participants]
    .sort((a, b) => b.bucks - a.bucks || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })), [participants]);
  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return sortedParticipants.filter(participant => !term || participant.name.toLowerCase().includes(term));
  }, [sortedParticipants, search]);
  const totalBucks = participants.reduce((sum, participant) => sum + participant.bucks, 0);
  const yearChoices = [...new Set([...(state?.years ?? []), currentBanquetYear(), currentBanquetYear() + 1, year])].sort((a, b) => b - a);
  const canReset = onlineOnly && !saving && !loading && !!state?.updatedAt && participants.length > 0 && !readingFile && !review;

  const resetPointsAndItems = async () => {
    if (!canReset || !state?.updatedAt) return;
    if (!confirm([
      `Reset points and items for ${year}?`,
      `Keep all ${participants.length} employees and their vote counts. Restore each employee’s original starting points.`,
      'Remove point adjustments, game awards, voting payouts and all sales. Restart at item #1.',
      'This cannot be undone.',
    ].join('\n\n'))) return;
    if (await run({ type: 'resetPointsAndItems', expectedUpdatedAt: state.updatedAt })) setSearch('');
  };

  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setReview(null);
    setReadingFile(file.name);
    setError('');
    try {
      const result = await readBanquetEmployeeFile(file);
      setReview({ ...result, filename: file.name, year });
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : 'Try saving the file again in Excel.';
      setError(`Could not read ${file.name}. ${detail}`);
    } finally {
      setReadingFile('');
    }
  };

  const loadEmployees = async () => {
    if (!review || review.year !== year || !review.participants.length) return;
    if (await run({ type: 'importParticipants', participants: review.participants })) {
      setReview(null);
      setSearch('');
    }
  };

  const exportExcel = async () => {
    const XLSX = await import('xlsx');
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet(banquetExportRows(participants));
    sheet['!cols'] = [{ wch: 5 }, { wch: 25 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 28 }, ...BANQUET_GAMES.map(() => ({ wch: 18 }))];
    XLSX.utils.book_append_sheet(workbook, sheet, 'Auction Results');
    XLSX.writeFile(workbook, `BanquetBucks_Results_${year}_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const addParticipant = async (event: FormEvent) => {
    event.preventDefault();
    const participant = parseParticipantInput({
      name: newParticipant.name, hireDate: newParticipant.hireDate || null,
      yearsEmployed: newParticipant.yearsEmployed === '' ? null : Number(newParticipant.yearsEmployed),
      bucks: newParticipant.bucks === '' ? NaN : Number(newParticipant.bucks),
    });
    if (!participant) return setError('Enter a name and whole-number bucks. Hire date is optional (MM/DD/YYYY).');
    if (await run({ type: 'addParticipant', participant })) setNewParticipant({ name: '', hireDate: '', yearsEmployed: '', bucks: '' });
  };

  return <main data-banquet-page ref={pageRef} className={`${styles.page} ${projectorView ? styles.projectorMode : ''}`}>
    <div className={styles.container}>
    <header className={styles.heading}>
      <div className={styles.headingText}>
        <h1>Banquet Bucks Points</h1>
        <p className={styles.summary}>{participants.length} participants · {totalBucks.toLocaleString()} bucks remaining</p>
        <BanquetConnection {...connection} />
      </div>
    </header>

    <div className={styles.toolbar}>
      <label className={styles.toolbarField}>Banquet year
        <select aria-label="Banquet year" className={`${styles.toolbarInput} ${styles.yearSelect}`} value={year}
          onChange={event => { setReview(null); setYear(Number(event.target.value)); }} disabled={saving || !!readingFile}>
          {yearChoices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
        </select>
      </label>
      <button type="button" className={`${styles.button} ${styles.orange}`} onClick={() => setProjectorView(!projectorView)}>
        {projectorView ? 'Show Awards & Editing' : 'Projector View'}
      </button>
      {!projectorView && <>
      <Link href={`/banquet-bucks/auction?year=${year}`} className={`${styles.button} ${styles.orange}`}>Open Auction</Link>
      <Link href={`/banquet-bucks/voting?year=${year}`} className={`${styles.button} ${styles.purple}`}>🗳️ Go to Voting</Link>
      <button className={`${styles.button} ${styles.teal}`} onClick={() => void exportExcel()} disabled={!participants.length}>📥 Download Excel</button>
      <label className={`${styles.button} ${styles.upload}`}>📁 Upload Employee File
        <input type="file" accept=".xlsx,.xls,.csv,.txt" aria-label="Upload employee file" onChange={upload} disabled={saving || !!readingFile || !onlineOnly} />
      </label>
      <button type="button" className={`${styles.button} ${styles.orange}`} disabled={!canReset}
        title={onlineOnly ? 'Restore starting points and restart at item #1. Keep employees and votes.' : 'Reconnect and sync pending changes first.'}
        onClick={resetPointsAndItems}>
        Reset Points &amp; Items
      </button>
      <Link href="/help/banquet-bucks" className={`${styles.button} ${styles.blue}`}>Info / Help</Link>
      </>}
      <button className={`${styles.button} ${styles.green}`} onClick={() => void reload()} disabled={loading || saving}>{loading ? 'Refreshing…' : 'Refresh'}</button>
      <FullscreenButton targetRef={pageRef} onError={setError} />
      {!projectorView && <input aria-label="Find employee" type="search" placeholder="Find employee" className={styles.searchInput} value={search} onChange={event => setSearch(event.target.value)} />}
    </div>

    <div aria-live="polite" className={styles.status}>
      {error ? <p role="alert" className={styles.error}>{error}</p> : readingFile ? <p>Reading {readingFile}…</p> : saving ? <p>Saving…</p> : message && !review ? <p className={styles.success}>{message}</p> : null}
    </div>

    {!projectorView && review && review.year === year && <section className={`${styles.section} ${styles.importReview}`} aria-label="Review employee file" aria-live="polite">
      <h2>{review.filename}</h2>
      {review.participants.length ? <>
        <p>{review.participants.length} {review.participants.length === 1 ? 'employee' : 'employees'} ready for {year}{review.bucksColumn && <> using <strong>{review.bucksColumn}</strong></>}.</p>
        <p>Loading this file replaces the {year} roster and clears its awards, auction items and votes.</p>
      </> : <p role="alert">No employees could be loaded. Check that the file includes employee names and whole-number bucks.</p>}
      {review.errors.length > 0 && <ul className={styles.error}>{review.errors.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
      <div className={styles.reviewActions}>
        {review.participants.length > 0 && <button type="button" className={`${styles.button} ${styles.green}`} disabled={saving || state?.year !== year || !onlineOnly}
          onClick={loadEmployees}>Load employees for {year}</button>}
        <button type="button" className={`${styles.button} ${styles.blue}`} onClick={() => setReview(null)} disabled={saving}>
          {review.participants.length ? 'Cancel' : 'Dismiss'}
        </button>
      </div>
    </section>}

    <WinnerAnnouncement key={year} state={state?.year === year ? state : null} />

    <section className={`${styles.section} ${styles.tableSection}`} aria-label="Employee points">
      {!state || loading ? <div className={styles.emptyState} role="status">
        {loading ? 'Loading the employee list…' : 'The saved list could not be loaded. Press Refresh to try again.'}
      </div> : !participants.length ? <div className={styles.emptyState}>
        <strong>No employees loaded for {year}</strong>
        <span>Choose Upload Employee File to load an Excel, CSV or text roster.</span>
      </div> : projectorView ? <ProjectorBalances participants={sortedParticipants} /> : !visible.length ? <div className={styles.emptyState} role="status">No employee matches that search.</div> :
      <div className={styles.tableScroll}>
      <table className={styles.table}>
        <thead>
          <tr><th>Employee</th><th>Hire Date</th><th># of Years</th><th>Banquet Bucks</th><th>Actions</th>
            {BANQUET_GAMES.map(game => <th key={game.key}>{game.label}</th>)}
            <th>Items Won</th></tr>
        </thead>
        <tbody>
          {visible.map((participant, index) => <tr key={participant.id}>
            <td><strong>{index + 1}. {participant.name}</strong></td>
            <td>{formatHireDate(participant.hireDate)}</td>
            <td>{participant.yearsEmployed === null ? '-' : participant.yearsEmployed.toFixed(2)}</td>
            <td className={styles.bucks}>💰 {participant.bucks}</td>
            <td><AmountButton label="Adjust Bucks" title={`Add or subtract bucks for ${participant.name}`} allowNegative disabled={saving}
              className={`${styles.smallButton} ${styles.adjustButton}`}
              onSubmit={delta => run({ type: 'adjustBucks', participantId: participant.id, delta })} /></td>
            {BANQUET_GAMES.map(game => {
              const award = participant.games[game.key];
              return <td key={game.key}>{award
                ? <button className={`${styles.smallButton} ${styles.wonButton}`} disabled={saving}
                  title={`${award.source === 'voting' ? 'Awarded from voting. ' : ''}Click to undo`}
                  onClick={() => { if (confirm(`Undo ${participant.name}'s ${game.label} win and remove ${award.amount} bucks?`)) void run({ type: 'undoGame', participantId: participant.id, game: game.key }); }}>
                  ✅ {award.amount}{award.source === 'voting' ? ' 🗳️' : ''}</button>
                : <AmountButton label="Award" title={`${game.label} bucks for ${participant.name}`} disabled={saving}
                  className={`${styles.smallButton} ${styles.awardButton}`}
                  onSubmit={amount => run({ type: 'awardGame', participantId: participant.id, game: game.key, amount })} />}</td>;
            })}
            <td className={styles.items}>{participant.items.length ? participant.items.map(item =>
              <span key={item.itemNumber} className={styles.itemChip}>#{item.itemNumber} · {item.price}</span>) : <span>-</span>}</td>
          </tr>)}
        </tbody>
      </table>
      </div>
      }
    </section>

    {!projectorView && <form onSubmit={addParticipant} className={`${styles.section} ${styles.formSection}`}>
      <h2>Add Participant</h2>
      <div className={styles.formRow}>
      <label className={styles.formField}>Name<input className={styles.formInput} value={newParticipant.name} onChange={event => setNewParticipant({ ...newParticipant, name: event.target.value })} /></label>
      <label className={styles.formField}>Hire Date<input className={styles.formInput} placeholder="MM/DD/YYYY" value={newParticipant.hireDate} onChange={event => setNewParticipant({ ...newParticipant, hireDate: event.target.value })} /></label>
      <label className={styles.formField}># of Years<input type="number" step="0.01" min={0} className={styles.formInput} value={newParticipant.yearsEmployed} onChange={event => setNewParticipant({ ...newParticipant, yearsEmployed: event.target.value })} /></label>
      <label className={styles.formField}>Initial Bucks<input type="number" step={1} min={0} className={styles.formInput} value={newParticipant.bucks} onChange={event => setNewParticipant({ ...newParticipant, bucks: event.target.value })} /></label>
      <button type="submit" className={`${styles.button} ${styles.purple}`} disabled={saving || !onlineOnly}>Add Participant</button>
      </div>
    </form>}
    {!projectorView && !!participants.length && <button type="button" className={`${styles.button} ${styles.red}`} disabled={!canReset}
      onClick={() => { if (confirm(`Delete ALL ${year} employees, awards, auction items and votes? To keep employees, cancel and use Reset Points & Items instead. This cannot be undone.`)) void run({ type: 'resetEvent' }); }}>
      Delete {year} Roster &amp; Results
    </button>}
    </div>
  </main>;
}
