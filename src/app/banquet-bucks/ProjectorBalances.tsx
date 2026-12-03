'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import type { BanquetParticipant } from '@/lib/banquetBucks';
import styles from './BanquetBucks.module.css';

export default function ProjectorBalances({ participants }: { participants: BanquetParticipant[] }) {
  const listRef = useRef<HTMLOListElement>(null);
  const [layout, setLayout] = useState({ columns: 1, rows: Math.max(1, participants.length), fontSize: 16 });

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !participants.length) return;

    const fit = () => {
      const { width, height } = list.getBoundingClientRect();
      const first = list.querySelector('li');
      if (!first || width <= 0 || height <= 0) return;

      const cellStyle = getComputedStyle(first);
      const currentFontSize = parseFloat(cellStyle.fontSize);
      const horizontalSpace = parseFloat(cellStyle.paddingLeft) + parseFloat(cellStyle.paddingRight) + parseFloat(cellStyle.columnGap);
      const verticalSpace = parseFloat(cellStyle.paddingTop) + parseFloat(cellStyle.paddingBottom) + parseFloat(cellStyle.borderBottomWidth);
      const lineHeight = parseFloat(cellStyle.lineHeight) / currentFontSize;
      const columnGap = parseFloat(getComputedStyle(list).columnGap);
      // Measure the rendered names and tabular balances, including their actual font weights.
      const widestText = Math.max(...Array.from(list.children, item =>
        Array.from(item.children).reduce((sum, text) => sum + text.getBoundingClientRect().width, 0) / currentFontSize));
      let best = { columns: 1, rows: participants.length, fontSize: 0 };
      for (let columns = 1; columns <= participants.length; columns++) {
        const rows = Math.ceil(participants.length / columns);
        const cellWidth = (width - columnGap * (columns - 1)) / columns;
        const fontSize = Math.min((cellWidth - horizontalSpace) / widestText, (height / rows - verticalSpace) / lineHeight);
        if (fontSize > best.fontSize) best = { columns, rows, fontSize };
      }
      const next = { ...best, fontSize: Math.max(1, Math.floor(best.fontSize) - 1) };
      setLayout(current => current.columns === next.columns && current.rows === next.rows && current.fontSize === next.fontSize ? current : next);
    };

    const observer = new ResizeObserver(fit);
    observer.observe(list);
    fit();
    return () => observer.disconnect();
  }, [participants]);

  return <ol ref={listRef} className={styles.projectorList} aria-label="Employee balances" style={{
    gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`,
    gridTemplateRows: `repeat(${layout.rows}, minmax(0, 1fr))`,
    fontSize: layout.fontSize,
  }}>
    {participants.map((participant, index) => <li key={participant.id}>
      <span className={styles.projectorName}><span className={styles.projectorRank}>{index + 1}.</span> {participant.name}</span>
      <strong className={styles.projectorBucks}>{participant.bucks.toLocaleString()}</strong>
    </li>)}
  </ol>;
}
