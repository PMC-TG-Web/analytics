'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { currentBanquetYear, parseBanquetYear, type BanquetAction, type BanquetState } from '@/lib/banquetBucks';

const POLL_MS = 3_000;

// Loads one year's banquet from the database and applies changes through the API,
// so every screen at the banquet works from the same saved data.
export function useBanquetBucks() {
  const [year, setYear] = useState(() => currentBanquetYear());
  const [yearReady, setYearReady] = useState(false);
  const [state, setState] = useState<BanquetState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const savingRef = useRef(false);
  const yearRef = useRef(year);
  const requestVersion = useRef(0);
  const activeReads = useRef(new Map<number, number>());
  const channelRef = useRef<BroadcastChannel | null>(null);

  useEffect(() => {
    const requested = parseBanquetYear(new URLSearchParams(window.location.search).get('year'));
    if (requested !== null) setYear(requested);
    setYearReady(true);
  }, []);

  const reload = useCallback(async (quiet = false) => {
    const requested = yearRef.current;
    if (quiet && activeReads.current.has(requested)) return;
    activeReads.current.set(requested, (activeReads.current.get(requested) ?? 0) + 1);
    const version = ++requestVersion.current;
    if (!quiet) setLoading(true);
    try {
      const response = await fetch(`/api/banquet-bucks?year=${requested}`, { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body?.year !== requested || !Array.isArray(body.participants)) throw new Error(body?.error || 'Unable to load Banquet Bucks. Refresh and try again.');
      if (version === requestVersion.current && requested === yearRef.current && !savingRef.current) { setState(body); setLoadError(''); }
    } catch (reason) {
      if (version === requestVersion.current && !quiet) setLoadError(reason instanceof Error ? reason.message : 'Unable to load Banquet Bucks.');
    } finally {
      const remaining = (activeReads.current.get(requested) ?? 1) - 1;
      if (remaining) activeReads.current.set(requested, remaining);
      else activeReads.current.delete(requested);
      if (version === requestVersion.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!yearReady) return;
    yearRef.current = year;
    setState(null);
    setMessage('');
    setError('');
    setLoadError('');
    const url = new URL(window.location.href);
    if (url.searchParams.get('year') !== String(year)) {
      url.searchParams.set('year', String(year));
      window.history.replaceState(window.history.state, '', url);
    }
    void reload();
  }, [year, yearReady, reload]);

  useEffect(() => {
    if (!yearReady) return;
    const refresh = () => { if (document.visibilityState === 'visible' && !savingRef.current) void reload(true); };
    const timer = window.setInterval(refresh, POLL_MS);
    window.addEventListener('focus', refresh);
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('banquet-bucks');
    channelRef.current = channel;
    if (channel) channel.onmessage = event => {
      if (event.data?.year === yearRef.current && !savingRef.current) void reload(true);
    };
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      channel?.close();
      channelRef.current = null;
    };
  }, [reload, yearReady]);

  const run = useCallback(async (action: BanquetAction): Promise<boolean> => {
    if (savingRef.current) return false;
    const requestedYear = yearRef.current;
    ++requestVersion.current;
    savingRef.current = true;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      const response = await fetch('/api/banquet-bucks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: requestedYear, action }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body?.state?.year !== requestedYear || !Array.isArray(body.state.participants)) {
        setError(body?.error || 'Unable to confirm the change. Refresh to check the saved roster.');
        return false;
      }
      ++requestVersion.current;
      if (yearRef.current === requestedYear) {
        setState(body.state);
        setMessage(body.message || 'Saved.');
        setError('');
        setLoadError('');
      }
      channelRef.current?.postMessage({ year: requestedYear });
      return true;
    } catch {
      setError('Unable to reach the server. Check the connection and try again.');
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
      setLoading(false);
    }
  }, []);

  return { year, setYear, state, loading, saving, error: error || loadError, message, setError, reload, run };
}
