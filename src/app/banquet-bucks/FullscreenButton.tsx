'use client';

import { useEffect, useState, type RefObject } from 'react';
import styles from './BanquetBucks.module.css';

export default function FullscreenButton({ targetRef, onError }: {
  targetRef: RefObject<HTMLElement | null>;
  onError: (message: string) => void;
}) {
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const sync = () => setIsFullscreen(document.fullscreenElement === targetRef.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, [targetRef]);

  const toggle = async () => {
    try {
      if (document.fullscreenElement === targetRef.current) await document.exitFullscreen();
      else await targetRef.current?.requestFullscreen();
    } catch (error) {
      onError(error instanceof Error ? `Could not change full-screen mode: ${error.message}` : 'Could not change full-screen mode.');
    }
  };

  return <button type="button" className={`${styles.button} ${styles.blue}`} onClick={() => void toggle()}
    aria-label={isFullscreen ? 'Exit full screen' : 'Enter full screen'}>
    {isFullscreen ? 'Exit Full Screen' : 'Full Screen'}
  </button>;
}
