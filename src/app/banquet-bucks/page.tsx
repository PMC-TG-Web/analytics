'use client';

import Link from 'next/link';
import { useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  BANQUET_GAMES, banquetExportRows, currentBanquetYear, formatHireDate, parseEmployeeFile, parseParticipantInput,
  type BanquetParticipant,
} from '@/lib/banquetBucks';
import AmountButton from './AmountButton';
import { useBanquetBucks } from './useBanquetBucks';

const input = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 sm:text-sm';
const button = 'rounded-lg border border-slate-300 bg-white px-4 py-2 text-center text-sm font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-40';
const label = 'text-xs font-semibold text-slate-600';

export default function BanquetBucksPage() {
  const { year, setYear, state, loading, saving, error, message, setError, reload, run } = useBanquetBucks();
  const [price, setPrice] = useState('');
  const [customItem, setCustomItem] = useState('');
  const [search, setSearch] = useState('');
  const [newParticipant, setNewParticipant] = useState({ name: '', hireDate: '', yearsEmployed: '', bucks: '' });

  const participants = useMemo(() => state?.participants ?? [], [state]);
  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return term ? participants.filter(participant => participant.name.toLowerCase().includes(term)) : participants;
  }, [participants, search]);
  const totalBucks = participants.reduce((sum, participant) => sum + participant.bucks, 0);
  const nextItem = state?.nextAuctionItem ?? 1;
  const itemNumber = customItem.trim() ? Number(customItem) : nextItem;
  const priceValue = Number(price);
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

  return <main className="mx-auto max-w-[1900px] space-y-4 p-3 text-slate-900 sm:p-6">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><p className="mb-1 text-xs font-bold uppercase tracking-[0.18em] text-indigo-700">Company banquet</p>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Banquet Bucks auction</h1>
        <p className="mt-1 text-sm text-slate-600">{participants.length} participants · {totalBucks.toLocaleString()} bucks remaining</p></div>
      <div className="flex flex-wrap items-center gap-2">
        <label className={label}>Banquet year{' '}
          <select aria-label="Banquet year" className={input} value={year} onChange={event => setYear(Number(event.target.value))} disabled={saving}>
            {yearChoices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
          </select></label>
        <Link href={`/banquet-bucks/voting?year=${year}`} className={button}>🗳️ Voting</Link>
        <Link href="/help/banquet-bucks" className={button}>Info / Help</Link>
        <button className={button} onClick={() => void reload()} disabled={loading || saving}>{loading ? 'Loading…' : 'Refresh'}</button>
      </div>
    </header>

    <section aria-label="Current auction item" className="flex flex-wrap items-end gap-3 rounded-xl border border-indigo-200 bg-indigo-50 p-3 sm:px-5">
      <div className="min-w-[10rem]"><p className="text-xs font-semibold uppercase text-indigo-700">Up next</p><p className="text-3xl font-bold text-indigo-900">Item #{nextItem}</p></div>
      <label className={label}>Item #<input aria-label="Item number" type="number" min={1} step={1} className={`${input} mt-1 block w-24`} value={customItem || String(nextItem)}
        onChange={event => setCustomItem(event.target.value === String(nextItem) ? '' : event.target.value)} /></label>
      <label className={label}>Winning price<input aria-label="Winning price" type="number" min={1} step={1} className={`${input} mt-1 block w-32`} value={price}
        onChange={event => setPrice(event.target.value)} placeholder="Bucks" /></label>
      <p className="flex-1 text-sm text-indigo-900">Enter the winning price, then press <strong>Award item</strong> on the winner&apos;s row. Change the item number to award an earlier or later item.</p>
      <button className={button} disabled={saving || !state} onClick={() => { if (confirm(`Skip item #${nextItem}?`)) void run({ type: 'skipItem', itemNumber: nextItem }); }}>Skip item #{nextItem}</button>
    </section>

    <div className="flex flex-wrap items-center gap-2">
      <input aria-label="Find employee" type="search" placeholder="Find employee" className={`${input} w-64`} value={search} onChange={event => setSearch(event.target.value)} />
      <div className="flex-1" />
      <button className={button} onClick={() => void exportExcel()} disabled={!participants.length}>📥 Download Excel</button>
      <label className={`${button} cursor-pointer`}>📁 Upload employee file<input type="file" accept=".csv,.txt" className="hidden" onChange={upload} disabled={saving} /></label>
      <button className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-40" disabled={saving || !participants.length}
        onClick={() => { if (confirm(`Delete ALL ${year} participants, awards, auction items and votes? This cannot be undone.`)) void run({ type: 'resetEvent' }); }}>Clear {year}</button>
    </div>

    <div aria-live="polite" className="min-h-[1.5rem] text-sm">
      {error ? <p role="alert" className="font-semibold text-rose-700">{error}</p> : message ? <p className="text-emerald-700">{message}</p> : saving ? <p className="text-slate-500">Saving…</p> : null}
    </div>

    <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <table className="w-full min-w-[1400px] border-collapse text-sm">
        <thead className="sticky top-0 z-10 bg-slate-100 text-xs uppercase tracking-wide text-slate-600">
          <tr>{['Employee', 'Hire date', 'Years', 'Banquet bucks', 'Adjust', 'Auction'].map(heading => <th key={heading} className="px-3 py-2 text-left">{heading}</th>)}
            {BANQUET_GAMES.map(game => <th key={game.key} className="px-2 py-2 text-center">{game.label}</th>)}
            <th className="px-3 py-2 text-left">Items won</th><th className="px-2 py-2"><span className="sr-only">Remove</span></th></tr>
        </thead>
        <tbody>
          {visible.map(participant => <tr key={participant.id} className="border-t border-slate-100 hover:bg-slate-50">
            <td className="px-3 py-2 font-semibold">{participant.name}</td>
            <td className="px-3 py-2 text-slate-600">{formatHireDate(participant.hireDate)}</td>
            <td className="px-3 py-2 text-slate-600">{participant.yearsEmployed === null ? '-' : participant.yearsEmployed.toFixed(2)}</td>
            <td className="px-3 py-2 text-base font-bold text-emerald-700">💰 {participant.bucks.toLocaleString()}</td>
            <td className="px-3 py-2"><AmountButton label="Adjust" title={`Add or subtract bucks for ${participant.name}`} allowNegative disabled={saving}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
              onSubmit={delta => run({ type: 'adjustBucks', participantId: participant.id, delta })} /></td>
            <td className="px-3 py-2"><button className="rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
              disabled={saving} onClick={() => void awardItem(participant)}>Award item #{Number.isSafeInteger(itemNumber) && itemNumber > 0 ? itemNumber : '?'}</button></td>
            {BANQUET_GAMES.map(game => {
              const award = participant.games[game.key];
              return <td key={game.key} className="px-2 py-2 text-center">{award
                ? <button className="rounded-md bg-emerald-50 px-2 py-1 text-xs font-semibold text-emerald-800 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-40" disabled={saving}
                  title={`${award.source === 'voting' ? 'Awarded from voting. ' : ''}Click to undo`}
                  onClick={() => { if (confirm(`Undo ${participant.name}'s ${game.label} win and remove ${award.amount} bucks?`)) void run({ type: 'undoGame', participantId: participant.id, game: game.key }); }}>
                  ✅ {award.amount}{award.source === 'voting' ? ' 🗳️' : ''}</button>
                : <AmountButton label="Award" title={`${game.label} bucks for ${participant.name}`} disabled={saving}
                  onSubmit={amount => run({ type: 'awardGame', participantId: participant.id, game: game.key, amount })} />}</td>;
            })}
            <td className="px-3 py-2"><div className="flex max-w-[16rem] flex-wrap gap-1">{participant.items.length ? participant.items.map(item =>
              <button key={item.itemNumber} title="Click to return this item" disabled={saving} onClick={() => undoItem(participant, item)}
                className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900 hover:bg-rose-100 hover:text-rose-800">#{item.itemNumber} · {item.price}</button>) : <span className="text-slate-400">-</span>}</div></td>
            <td className="px-2 py-2"><button aria-label={`Remove ${participant.name}`} title="Remove participant" disabled={saving} className="text-slate-400 hover:text-rose-600"
              onClick={() => { if (confirm(`Remove ${participant.name}? Their awards, items and votes are deleted too.`)) void run({ type: 'deleteParticipant', participantId: participant.id }); }}>✕</button></td>
          </tr>)}
          {!visible.length && <tr><td colSpan={8 + BANQUET_GAMES.length} className="px-3 py-8 text-center text-slate-500">
            {loading ? 'Loading…' : participants.length ? 'No employee matches that search.' : `No participants for ${year} yet. Upload the employee file or add participants below.`}</td></tr>}
        </tbody>
      </table>
    </div>

    <form onSubmit={addParticipant} className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-3 sm:px-5">
      <h2 className="w-full text-sm font-bold">Add participant</h2>
      <label className={label}>Name<input className={`${input} mt-1 block`} value={newParticipant.name} onChange={event => setNewParticipant({ ...newParticipant, name: event.target.value })} /></label>
      <label className={label}>Hire date<input className={`${input} mt-1 block`} placeholder="MM/DD/YYYY" value={newParticipant.hireDate} onChange={event => setNewParticipant({ ...newParticipant, hireDate: event.target.value })} /></label>
      <label className={label}>Years employed<input type="number" step="0.01" min={0} className={`${input} mt-1 block w-32`} value={newParticipant.yearsEmployed} onChange={event => setNewParticipant({ ...newParticipant, yearsEmployed: event.target.value })} /></label>
      <label className={label}>Starting bucks<input type="number" step={1} min={0} className={`${input} mt-1 block w-32`} value={newParticipant.bucks} onChange={event => setNewParticipant({ ...newParticipant, bucks: event.target.value })} /></label>
      <button type="submit" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-40" disabled={saving}>Add participant</button>
    </form>
  </main>;
}
