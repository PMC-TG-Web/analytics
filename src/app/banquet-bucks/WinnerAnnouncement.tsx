'use client';

import { useEffect, useRef, useState } from 'react';
import { newAuctionWinner, type AuctionWinner, type BanquetState } from '@/lib/banquetBucks';
import styles from './BanquetBucks.module.css';

export default function WinnerAnnouncement({ state }: { state: BanquetState | null }) {
  const previous = useRef<BanquetState | null>(null);
  const [winner, setWinner] = useState<AuctionWinner | null>(null);

  useEffect(() => {
    if (!state) return;
    const next = newAuctionWinner(previous.current, state);
    previous.current = state;
    if (next) setWinner(next);
  }, [state]);

  useEffect(() => {
    if (!winner) return;
    const timer = window.setTimeout(() => setWinner(null), 30_000);
    return () => window.clearTimeout(timer);
  }, [winner]);

  const person = winner && state?.participants.find(participant => participant.id === winner.participantId
    && participant.items.some(item => item.itemNumber === winner.itemNumber && item.awardedAt === winner.awardedAt));

  return <div className={winner && person ? styles.winnerAnnouncement : undefined} aria-live="polite" aria-atomic="true">
    {winner && person && <section key={winner.key} className={styles.winnerCard} aria-label="Auction winner announcement">
      <button type="button" className={styles.winnerDismiss} aria-label="Dismiss winner announcement" onClick={() => setWinner(null)}>Dismiss</button>
      <svg className={styles.winnerTrophy} viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
        <path d="M20 9h24v13c0 12-6 19-12 19s-12-7-12-19V9ZM20 15H9v7c0 9 5 14 15 14M44 15h11v7c0 9-5 14-15 14M32 41v13M21 56h22" />
      </svg>
      <div>
        <h2 className={styles.winnerTitle}>WINNER!!!</h2>
        <p className={styles.winnerName}>{winner.name}</p>
        <p className={styles.winnerDetail}>Item #{winner.itemNumber} · {winner.price.toLocaleString()} points</p>
      </div>
      <p className={styles.winnerBalance}><strong>{person.bucks.toLocaleString()}</strong><span>points left</span></p>
    </section>}
  </div>;
}
