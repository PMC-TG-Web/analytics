'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { currentBanquetYear, MAX_BUCKS, participantNameKey } from '@/lib/banquetBucks';
import FullscreenButton from '../FullscreenButton';
import BanquetConnection from '../BanquetConnection';
import styles from '../BanquetBucks.module.css';
import { useBanquetBucks } from '../useBanquetBucks';

export default function BanquetAuctionPage() {
  const { year, setYear, state, loading, saving, error, message, setError, reload, run, connection } = useBanquetBucks();
  const pageRef = useRef<HTMLElement>(null);
  const priceRef = useRef<HTMLInputElement>(null);
  const winnerInputRef = useRef<HTMLInputElement>(null);
  const winnerFieldRef = useRef<HTMLDivElement>(null);
  const [customItem, setCustomItem] = useState('');
  const [price, setPrice] = useState('');
  const [winnerName, setWinnerName] = useState('');
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [activeWinnerId, setActiveWinnerId] = useState<string | null>(null);
  const participants = useMemo(() => state?.participants ?? [], [state]);
  const winnerQuery = participantNameKey(winnerName);
  const matchingWinners = useMemo(() => {
    const priority = (name: string) => {
      const key = participantNameKey(name);
      if (key.startsWith(winnerQuery)) return 0;
      if (key.split(' ').some(word => word.startsWith(winnerQuery))) return 1;
      return 2;
    };
    return participants.filter(person => participantNameKey(person.name).includes(winnerQuery))
      .sort((a, b) => priority(a.name) - priority(b.name) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }, [participants, winnerQuery]);
  const activeWinnerIndex = matchingWinners.findIndex(person => person.id === activeWinnerId);
  const nextItem = state?.nextAuctionItem ?? 1;
  const yearChoices = [...new Set([...(state?.years ?? []), currentBanquetYear(), currentBanquetYear() + 1, year])].sort((a, b) => b - a);
  const sales = participants.flatMap(person => person.items.map(item => ({ ...item, name: person.name })))
    .sort((a, b) => (b.awardedAt ?? '').localeCompare(a.awardedAt ?? '') || b.itemNumber - a.itemNumber);

  // Discard a typed number when another tab restarts the auction, but keep it across normal polls.
  const started = nextItem !== 1 || sales.length > 0;
  const [wasStarted, setWasStarted] = useState(started);
  if (started !== wasStarted) {
    setWasStarted(started);
    if (!started) setCustomItem('');
  }

  useEffect(() => {
    if (!suggestionsOpen) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (event.target instanceof Node && !winnerFieldRef.current?.contains(event.target)) {
        setSuggestionsOpen(false);
        setActiveWinnerId(null);
      }
    };
    document.addEventListener('pointerdown', closeOnOutsidePress);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePress);
  }, [suggestionsOpen]);

  useEffect(() => {
    if (suggestionsOpen && activeWinnerIndex >= 0) {
      document.getElementById(`auction-winner-option-${activeWinnerIndex}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [suggestionsOpen, activeWinnerIndex]);

  const selectWinner = (name: string) => {
    setWinnerName(name);
    setSuggestionsOpen(false);
    setActiveWinnerId(null);
  };

  const completeWinner = (event: KeyboardEvent<HTMLInputElement>) => {
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && matchingWinners.length) {
      event.preventDefault();
      const next = event.key === 'ArrowDown'
        ? Math.min(activeWinnerIndex + 1, matchingWinners.length - 1)
        : activeWinnerIndex < 0 ? matchingWinners.length - 1 : Math.max(activeWinnerIndex - 1, 0);
      setSuggestionsOpen(true);
      setActiveWinnerId(matchingWinners[next].id);
      return;
    }
    if (event.key === 'Escape' && suggestionsOpen) {
      event.preventDefault();
      setSuggestionsOpen(false);
      setActiveWinnerId(null);
      return;
    }
    const exactMatch = participants.some(person => participantNameKey(person.name) === winnerQuery);
    if (event.key === 'Tab' && !event.shiftKey && matchingWinners.length
      && (activeWinnerIndex >= 0 || (winnerQuery && !exactMatch))) {
      selectWinner(matchingWinners[activeWinnerIndex < 0 ? 0 : activeWinnerIndex].name);
    } else if (event.key === 'Enter' && suggestionsOpen
      && (activeWinnerIndex >= 0 || (winnerQuery && !exactMatch && matchingWinners.length === 1))) {
      event.preventDefault();
      selectWinner(matchingWinners[activeWinnerIndex < 0 ? 0 : activeWinnerIndex].name);
    }
  };

  const undoSale = async (sale: typeof sales[number]) => {
    if (!confirm(`Refund ${sale.name} ${sale.price} points and put item #${sale.itemNumber} back up for auction?`)) return;
    if (await run({ type: 'undoItem', itemNumber: sale.itemNumber })) setCustomItem('');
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
      setSuggestionsOpen(false);
      setActiveWinnerId(null);
      requestAnimationFrame(() => priceRef.current?.focus());
    }
  };

  return <main data-banquet-page ref={pageRef} className={styles.page}>
    <div className={`${styles.container} ${styles.auctionContainer}`}>
      <header className={styles.heading}>
        <div className={styles.headingText}>
          <h1>Banquet Bucks Auction</h1>
          <BanquetConnection {...connection} />
        </div>
      </header>

      <nav className={`${styles.toolbar} ${styles.auctionToolbar}`} aria-label="Auction controls">
        <label className={`${styles.toolbarField} ${styles.auctionYear}`}>Banquet year
          <select aria-label="Banquet year" className={`${styles.toolbarInput} ${styles.yearSelect}`} value={year} disabled={saving}
            onChange={event => {
              setYear(Number(event.target.value));
              setCustomItem('');
              setPrice('');
              setWinnerName('');
              setSuggestionsOpen(false);
              setActiveWinnerId(null);
            }}>
            {yearChoices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
          </select>
        </label>
        <Link href={`/banquet-bucks?year=${year}`} target="_blank" rel="noopener noreferrer"
          className={`${styles.button} ${styles.purple} ${styles.auctionPoints}`}>Open Points Table ↗</Link>
        <button type="button" className={`${styles.button} ${styles.orange} ${styles.auctionSkip}`} disabled={saving || loading || !state}
          onClick={() => { if (confirm(`Skip Auction Item #${nextItem}?`)) void run({ type: 'skipItem', itemNumber: nextItem }); }}>Skip Current Item</button>
        <button type="button" className={`${styles.button} ${styles.green} ${styles.auctionRefresh}`} disabled={saving || loading}
          onClick={() => void reload()}>{loading ? 'Refreshing…' : 'Refresh'}</button>
        <div className={styles.auctionFullscreen}><FullscreenButton targetRef={pageRef} onError={setError} /></div>
      </nav>

      <form className={`${styles.section} ${styles.auctionForm}`} onSubmit={award} aria-label="Award auction item">
        <fieldset className={styles.auctionFields} disabled={saving || loading || !participants.length}>
          <label className={styles.formField}>Auction item #
            <input aria-label="Auction item number" className={styles.formInput} type="number" inputMode="numeric" min={1} max={MAX_BUCKS} step={1} required
              value={customItem || String(nextItem)} onChange={event => setCustomItem(event.target.value)} />
          </label>
          <label className={styles.formField}>Winning price
            <input ref={priceRef} aria-label="Winning price" className={styles.formInput} type="number" inputMode="numeric" min={1} max={MAX_BUCKS} step={1}
              placeholder="Points" required value={price} onChange={event => setPrice(event.target.value)} />
          </label>
          <div ref={winnerFieldRef} className={`${styles.formField} ${styles.winnerField}`}
            onBlur={event => {
              if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
                setSuggestionsOpen(false);
                setActiveWinnerId(null);
              }
            }}>
            <label htmlFor="auction-winner">Winner</label>
            <input ref={winnerInputRef} id="auction-winner" aria-label="Auction winner" className={styles.formInput}
              role="combobox" aria-autocomplete="list" aria-expanded={suggestionsOpen}
              aria-controls={suggestionsOpen ? 'auction-winner-options' : undefined}
              aria-activedescendant={suggestionsOpen && activeWinnerIndex >= 0 ? `auction-winner-option-${activeWinnerIndex}` : undefined}
              autoComplete="off" placeholder="Type employee name" required value={winnerName}
              onFocus={() => setSuggestionsOpen(true)}
              onChange={event => { setWinnerName(event.target.value); setSuggestionsOpen(true); setActiveWinnerId(null); }}
              onKeyDown={completeWinner} />
            {suggestionsOpen && <div className={styles.winnerSuggestions}>
              <div id="auction-winner-options" role="listbox" aria-label="Matching employees">
                {matchingWinners.map((person, index) => <button key={person.id} id={`auction-winner-option-${index}`}
                  type="button" role="option" tabIndex={-1} aria-selected={person.id === activeWinnerId}
                  className={styles.winnerOption} onMouseDown={event => event.preventDefault()}
                  onClick={event => {
                    selectWinner(person.name);
                    if (event.detail > 0 && window.matchMedia('(pointer: coarse)').matches) winnerInputRef.current?.blur();
                  }}>
                  <span>{person.name}</span><span>{person.bucks.toLocaleString()} points left</span>
                </button>)}
              </div>
              {!matchingWinners.length && <p className={styles.noWinnerMatches} role="status">No matching employees. Try another name.</p>}
            </div>}
          </div>
          <button type="submit" className={`${styles.button} ${styles.green} ${styles.soldButton}`}>{saving ? 'Saving…' : 'Sold! Enter Winner'}</button>
        </fieldset>
        <p className={styles.auctionHint}>Type a name and choose a match. On a keyboard, press Tab to complete it. {connection.view && !connection.view.online
          ? 'Keep using this browser for all sales until the changes sync.'
          : 'Points are deducted when the sale is saved.'}</p>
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
                  onClick={() => void undoSale(sale)}>Undo Sale</button></td>
              </tr>)}</tbody>
            </table>
          </div>}
      </section>
    </div>
  </main>;
}
