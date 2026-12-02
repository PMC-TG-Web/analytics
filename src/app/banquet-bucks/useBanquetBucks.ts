'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { currentBanquetYear, parseBanquetYear, type BanquetAction, type BanquetState } from '@/lib/banquetBucks';

const POLL_MS = 15_000;

// Loads one year's banquet from the database and applies changes through the API,
// so every screen at the banquet works from the same saved data.
export function useBanquetBucks() {
  const [year, setYear] = useState(() => currentBanquetYear());
  const [state, setState] = useState<BanquetState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const savingRef = useRef(false);
  const yearRef = useRef(year);

  useEffect(() => {
    const requested = parseBanquetYear(new URLSearchParams(window.location.search).get('year'));
    if (requested !== null) setYear(requested);
  }, []);

  const reload = useCallback(async (quiet = false) => {
    const requested = yearRef.current;
    if (!quiet) setLoading(true);
    try {
      const response = await fetch(`/api/banquet-bucks?year=${requested}`, { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Unable to load Banquet Bucks.');
      if (requested === yearRef.current && !savingRef.current) { setState(body); setError(''); }
    } catch (reason) {
      if (!quiet) setError(reason instanceof Error ? reason.message : 'Unable to load Banquet Bucks.');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    yearRef.current = year;
    const url = new URL(window.location.href);
    if (url.searchParams.get('year') !== String(year)) {
      url.searchParams.set('year', String(year));
      window.history.replaceState(window.history.state, '', url);
    }
    void reload();
  }, [year, reload]);

  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible' && !savingRef.current) void reload(true); };
    const timer = window.setInterval(refresh, POLL_MS);
    window.addEventListener('focus', refresh);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [reload]);

  const run = useCallback(async (action: BanquetAction): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setMessage('');
    try {
      const response = await fetch('/api/banquet-bucks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: yearRef.current, action }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(body.error || 'Unable to save the change.');
        return false;
      }
      setState(body.state);
      setMessage(body.message || 'Saved.');
      setError('');
      return true;
    } catch {
      setError('Unable to reach the server. Check the connection and try again.');
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, []);

  return { year, setYear, state, loading, saving, error, message, setError, reload, run };
}
