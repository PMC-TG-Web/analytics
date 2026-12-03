'use client';

import Link from 'next/link';
import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { currentBanquetYear, MAX_BUCKS, participantNameKey } from '@/lib/banquetBucks';
import FullscreenButton from '../FullscreenButton';
import styles from '../BanquetBucks.module.css';
import { useBanquetBucks } from '../useBanquetBucks';

export default function BanquetAuctionPage() {
  const { year, setYear, state, loading, saving, error, message, setError, reload, run } = useBanquetBucks();
  const pageRef = useRef<HTMLElement>(null);
  const priceRef = useRef<HTMLInputElement>(null);
  const [customItem, setCustomItem] = useState('');
  const [price, setPrice] = useState('');
  const [winnerName, setWinnerName] = useState('');
  const participants = useMemo(() => state?.participants ?? [], [state]);
  const nextItem = state?.nextAuctionItem ?? 1;
  const yearChoices = [...new Set([...(state?.years ?? []), currentBanquetYear(), currentBanquetYear() + 1, year])].sort((a, b) => b - a);
  const sales = participants.flatMap(person => person.items.map(item => ({ ...item, name: person.name })))
    .sort((a, b) => (b.awardedAt ?? '').localeCompare(a.awardedAt ?? '') || b.itemNumber - a.itemNumber);

  const completeWinner = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Tab' || event.shiftKey) return;
    const query = winnerName.trim().toLowerCase();
    if (!query || participants.some(person => participantNameKey(person.name) === participantNameKey(winnerName))) return;
    const names = participants.map(person => person.name);
    const match = names.find(name => name.toLowerCase().startsWith(query))
      ?? names.find(name => name.toLowerCase().split(/\s+/).some(word => word.startsWith(query)))
      ?? names.find(name => name.toLowerCase().includes(query));
    if (match) setWinnerName(match);
  };

  const award = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || loading || state?.year !== year) return;
    const itemNumber = customItem.trim() ? Number(customItem) : nextItem;
    const amount = Number(price);
    if (!Number.isSafeInteger(itemNumber) || itemNumber < 1 || itemNumber > MAX_BUCKS) return setError('Enter a valid auction item number.');
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_BUCKS) return setError('Enter a positive, whole-number winning price.');
    const winner = participants.find(person => participantNameKey(person.name) === participantNameKey(winnerName));
    if (!winner) return setError('Choose an employee from the winner list.');
    if (await run({ type: 'awardItem', participantId: winner.id, itemNumber, price: amount })) {
      setCustomItem('');
      setPrice('');
      setWinnerName('');
      requestAnimationFrame(() => priceRef.current?.focus());
    }
  };

  return <main ref={pageRef} className={styles.page}>
    <div className={`${styles.container} ${styles.auctionContainer}`}>
      <header className={styles.heading}>
        <div className={styles.headingText}>
          <h1>Banquet Bucks Auction</h1>
          <p className={styles.summary}>Item number. Price. Winner. Let the celebration begin.</p>
        </div>
      </header>

      <nav className={styles.toolbar} aria-label="Auction controls">
        <label className={styles.toolbarField}>Banquet year
          <select aria-label="Banquet year" className={`${styles.toolbarInput} ${styles.yearSelect}`} value={year} disabled={saving}
            onChange={event => {
              setYear(Number(event.target.value));
              setCustomItem('');
              setPrice('');
              setWinnerName('');
            }}>
            {yearChoices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
          </select>
        </label>
        <Link href={`/banquet-bucks?year=${year}`} target="_blank" rel="noopener noreferrer"
          className={`${styles.button} ${styles.purple}`}>Open Points Table ↗</Link>
        <button type="button" className={`${styles.button} ${styles.orange}`} disabled={saving || loading || !state}
          onClick={() => { if (confirm(`Skip Auction Item #${nextItem}?`)) void run({ type: 'skipItem', itemNumber: nextItem }); }}>Skip Current Item</button>
        <button type="button" className={`${styles.button} ${styles.green}`} disabled={saving || loading}
          onClick={() => void reload()}>{loading ? 'Refreshing…' : 'Refresh'}</button>
        <FullscreenButton targetRef={pageRef} onError={setError} />
      </nav>

      <form className={`${styles.section} ${styles.auctionForm}`} onSubmit={award} aria-label="Award auction item">
        <fieldset className={styles.auctionFields} disabled={saving || loading || !participants.length}>
          <label className={styles.formField}>Auction item #
            <input aria-label="Auction item number" className={styles.formInput} type="number" min={1} max={MAX_BUCKS} step={1} required
              value={customItem || String(nextItem)} onChange={event => setCustomItem(event.target.value)} />
          </label>
          <label className={styles.formField}>Winning price
            <input ref={priceRef} aria-label="Winning price" className={styles.formInput} type="number" min={1} max={MAX_BUCKS} step={1}
              placeholder="Points" required value={price} onChange={event => setPrice(event.target.value)} />
          </label>
          <label className={styles.formField}>Winner
            <input aria-label="Auction winner" className={styles.formInput} list="auction-employees" autoComplete="off" placeholder="Type employee name"
              required value={winnerName} onChange={event => setWinnerName(event.target.value)} onKeyDown={completeWinner} />
            <datalist id="auction-employees">
              {participants.map(person => <option key={person.id} value={person.name}>{person.bucks.toLocaleString()} points left</option>)}
            </datalist>
          </label>
          <button type="submit" className={`${styles.button} ${styles.green} ${styles.soldButton}`}>{saving ? 'Saving…' : 'Sold! Enter Winner'}</button>
        </fieldset>
        <p className={styles.auctionHint}>Type part of a name and press Tab to fill it in, then press Enter. Points are deducted only after the sale is saved.</p>
      </form>

      <div className={styles.status} aria-live="polite">
        {error ? <p role="alert">{error}</p> : message ? <p>{message}</p> : null}
      </div>

      <section className={`${styles.section} ${styles.formSection}`} aria-label="Auction sales">
        <h2>Sold Items</h2>
        {loading ? <p className={styles.emptyState} role="status">Loading the auction…</p>
          : !state ? <p className={styles.emptyState}>The auction could not be loaded. Press Refresh to try again.</p>
          : !participants.length ? <p className={styles.emptyState}>Load employees on the Points Table to start this year&apos;s auction.</p>
          : !sales.length ? <p className={styles.emptyState}>Ready for the first winner. No items sold for {year} yet.</p>
          : <div className={styles.tableScroll}>
            <table className={`${styles.table} ${styles.salesTable}`}>
              <thead><tr><th>Item #</th><th>Price</th><th>Winner</th><th>Correction</th></tr></thead>
              <tbody>{sales.map(sale => <tr key={sale.itemNumber}>
                <td>#{sale.itemNumber}</td><td>{sale.price.toLocaleString()}</td><td>{sale.name}</td>
                <td><button type="button" className={`${styles.smallButton} ${styles.adjustButton}`} disabled={saving}
                  aria-label={`Undo item ${sale.itemNumber}`}
                  onClick={() => { if (confirm(`Return item #${sale.itemNumber} and refund ${sale.name} ${sale.price} points?`)) void run({ type: 'undoItem', itemNumber: sale.itemNumber }); }}>Undo Sale</button></td>
              </tr>)}</tbody>
            </table>
          </div>}
      </section>
    </div>
  </main>;
}
