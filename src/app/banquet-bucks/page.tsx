'use client';

import Link from 'next/link';
import { useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  BANQUET_GAMES, banquetExportRows, currentBanquetYear, formatHireDate, parseEmployeeFile, parseParticipantInput,
  type BanquetParticipant,
} from '@/lib/banquetBucks';
import AmountButton from './AmountButton';
import styles from './BanquetBucks.module.css';
import { useBanquetBucks } from './useBanquetBucks';

export default function BanquetBucksPage() {
  const { year, setYear, state, loading, saving, error, message, setError, reload, run } = useBanquetBucks();
  const [price, setPrice] = useState('');
  const [customItem, setCustomItem] = useState('');
  const [search, setSearch] = useState('');
  const [selectedParticipantId, setSelectedParticipantId] = useState('');
  const [newParticipant, setNewParticipant] = useState({ name: '', hireDate: '', yearsEmployed: '', bucks: '' });

  const participants = useMemo(() => state?.participants ?? [], [state]);
  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return [...participants]
      .filter(participant => !term || participant.name.toLowerCase().includes(term))
      .sort((a, b) => b.bucks - a.bucks || a.name.localeCompare(b.name));
  }, [participants, search]);
  const totalBucks = participants.reduce((sum, participant) => sum + participant.bucks, 0);
  const nextItem = state?.nextAuctionItem ?? 1;
  const itemNumber = customItem.trim() ? Number(customItem) : nextItem;
  const priceValue = Number(price);
  const selectedParticipant = participants.find(participant => participant.id === selectedParticipantId);
  const yearChoices = [...new Set([...(state?.years ?? []), currentBanquetYear(), currentBanquetYear() + 1, year])].sort((a, b) => b - a);

  const awardItem = async (participant: BanquetParticipant) => {
    if (!Number.isSafeInteger(itemNumber) || itemNumber < 1) return setError('Enter a valid item number.');
    if (!Number.isSafeInteger(priceValue) || priceValue < 1) return setError('Enter the winning price before choosing the winner.');
    if (await run({ type: 'awardItem', participantId: participant.id, itemNumber, price: priceValue })) { setPrice(''); setCustomItem(''); }
  };

  const undoItem = (participant: BanquetParticipant, item: BanquetParticipant['items'][number]) => {
    if (confirm(`Return item #${item.itemNumber} and refund ${participant.name} ${item.price} bucks?`)) void run({ type: 'undoItem', itemNumber: item.itemNumber });
  };

  const upload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void file.text().then(content => {
      const { participants: rows, errors } = parseEmployeeFile(content);
      if (!rows.length) return setError(errors[0] || 'No employees were found in that file.');
      const problems = errors.length ? `\n\n${errors.length} line(s) will be skipped:\n${errors.slice(0, 5).join('\n')}${errors.length > 5 ? '\n…' : ''}` : '';
      if (confirm(`Replace the ${participants.length} participants for ${year} with ${rows.length} from ${file.name}? All awards, auction items and votes for ${year} will be cleared.${problems}`)) {
        void run({ type: 'importParticipants', participants: rows });
      }
    });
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

  return <main className={styles.page}>
    <div className={styles.container}>
    <header className={styles.heading}>
      <div className={styles.headingText}>
        <h1>Banquet Bucks Auction</h1>
        <p className={styles.summary}>{participants.length} participants · {totalBucks.toLocaleString()} bucks remaining</p>
      </div>
    </header>

    <div className={styles.toolbar}>
      <label className={styles.toolbarField}>Banquet year
        <select aria-label="Banquet year" className={`${styles.toolbarInput} ${styles.yearSelect}`} value={year}
          onChange={event => setYear(Number(event.target.value))} disabled={saving}>
          {yearChoices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
        </select>
      </label>
      <Link href={`/banquet-bucks/voting?year=${year}`} className={`${styles.button} ${styles.purple}`}>🗳️ Go to Voting</Link>
      <button className={`${styles.button} ${styles.orange}`} disabled={saving || !state}
        onClick={() => { if (confirm(`Skip Auction Item #${nextItem}?`)) void run({ type: 'skipItem', itemNumber: nextItem }); }}>
        Skip Current Item
      </button>
      <label className={styles.toolbarField}>Auction item #
        <input aria-label="Auction item number" type="number" min={1} step={1} className={styles.toolbarInput}
          value={customItem || String(nextItem)} onChange={event => setCustomItem(event.target.value === String(nextItem) ? '' : event.target.value)} />
      </label>
      <label className={styles.toolbarField}>Winning price
        <input aria-label="Winning price" type="number" min={1} step={1} className={`${styles.toolbarInput} ${styles.priceInput}`}
          value={price} onChange={event => setPrice(event.target.value)} placeholder="Bucks" />
      </label>
      <label className={styles.toolbarField}>Winner
        <select aria-label="Auction winner" className={`${styles.toolbarInput} ${styles.winnerSelect}`} value={selectedParticipantId}
          onChange={event => setSelectedParticipantId(event.target.value)} disabled={saving || !participants.length}>
          <option value="">Choose employee</option>
          {participants.map(participant => <option key={participant.id} value={participant.id}>{participant.name}</option>)}
        </select>
      </label>
      <button className={`${styles.button} ${styles.blue}`} disabled={saving || !participants.length}
        onClick={() => {
          if (!selectedParticipant) return setError('Choose an employee to award this item to.');
          void awardItem(selectedParticipant);
        }}>Award Specific Item #</button>
      <button className={`${styles.button} ${styles.teal}`} onClick={() => void exportExcel()} disabled={!participants.length}>📥 Download Excel</button>
      <label className={`${styles.button} ${styles.upload}`}>📁 Upload Employee File
        <input type="file" accept=".csv,.txt" aria-label="Upload employee file" onChange={upload} disabled={saving} />
      </label>
      <button className={`${styles.button} ${styles.red}`} disabled={saving || !participants.length}
        onClick={() => { if (confirm(`Delete ALL ${year} participants, awards, auction items and votes? This cannot be undone.`)) void run({ type: 'resetEvent' }); }}>
        Clear {year}
      </button>
      <Link href="/help/banquet-bucks" className={`${styles.button} ${styles.blue}`}>Info / Help</Link>
      <button className={`${styles.button} ${styles.green}`} onClick={() => void reload()} disabled={loading || saving}>{loading ? 'Refreshing…' : 'Refresh'}</button>
    </div>

    <div className={styles.searchRow}>
      <input aria-label="Find employee" type="search" placeholder="Find employee" className={styles.searchInput} value={search} onChange={event => setSearch(event.target.value)} />
    </div>

    <div aria-live="polite" className={styles.status}>
      {error ? <p role="alert" className={styles.error}>{error}</p> : message ? <p className={styles.success}>{message}</p> : saving ? <p>Saving…</p> : null}
    </div>

    <section className={`${styles.section} ${styles.tableSection}`} aria-label="Auction participants">
      {!state || loading ? <div className={styles.emptyState} role="status">
        {loading ? 'Loading the employee list…' : 'The saved list could not be loaded. Press Refresh to try again.'}
      </div> : !participants.length ? <div className={styles.emptyState}>
        <strong>No employees loaded for {year}</strong>
        <span>Upload an employee CSV to start. Data saved in the old browser app is not copied into the Analytics database automatically.</span>
      </div> : !visible.length ? <div className={styles.emptyState} role="status">No employee matches that search.</div> :
      <div className={styles.tableScroll}>
      <table className={styles.table}>
        <thead>
          <tr><th>Employee</th><th>Hire Date</th><th># of Years</th><th>Banquet Bucks</th><th>Actions</th>
            <th>Auction Item #{nextItem}</th>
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
            <td><button className={`${styles.smallButton} ${styles.awardButton}`}
              disabled={saving} onClick={() => void awardItem(participant)}>Award Item</button></td>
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
              <button key={item.itemNumber} title="Click to return this item" disabled={saving} onClick={() => undoItem(participant, item)}
                className={styles.itemChip}>#{item.itemNumber} · {item.price}</button>) : <span>-</span>}</td>
          </tr>)}
        </tbody>
      </table>
      </div>
      }
    </section>

    <form onSubmit={addParticipant} className={`${styles.section} ${styles.formSection}`}>
      <h2>Add Participant</h2>
      <div className={styles.formRow}>
      <label className={styles.formField}>Name<input className={styles.formInput} value={newParticipant.name} onChange={event => setNewParticipant({ ...newParticipant, name: event.target.value })} /></label>
      <label className={styles.formField}>Hire Date<input className={styles.formInput} placeholder="MM/DD/YYYY" value={newParticipant.hireDate} onChange={event => setNewParticipant({ ...newParticipant, hireDate: event.target.value })} /></label>
      <label className={styles.formField}># of Years<input type="number" step="0.01" min={0} className={styles.formInput} value={newParticipant.yearsEmployed} onChange={event => setNewParticipant({ ...newParticipant, yearsEmployed: event.target.value })} /></label>
      <label className={styles.formField}>Initial Bucks<input type="number" step={1} min={0} className={styles.formInput} value={newParticipant.bucks} onChange={event => setNewParticipant({ ...newParticipant, bucks: event.target.value })} /></label>
      <button type="submit" className={`${styles.button} ${styles.purple}`} disabled={saving}>Add Participant</button>
      </div>
    </form>
    </div>
  </main>;
}
