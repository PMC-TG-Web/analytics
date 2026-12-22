'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { currentBanquetYear, parseBanquetYear, type BanquetAction } from '@/lib/banquetBucks';
import { BanquetAccessError, refreshBanquet, submitBanquet, withBanquetLock, type BanquetView } from './banquetSync';
import { prepareBanquetPage } from './prepareBanquetPage';

const POLL_MS = 3_000;

export function useBanquetBucks() {
  const [year, setYear] = useState(() => currentBanquetYear());
  const [yearReady, setYearReady] = useState(false);
  const [view, setView] = useState<BanquetView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [pageReady, setPageReady] = useState(false);
  const savingRef = useRef(false);
  const yearRef = useRef(year);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const version = useRef(0);
  const reading = useRef(false);

  useEffect(() => {
    const requested = parseBanquetYear(new URLSearchParams(window.location.search).get('year'));
    if (requested !== null) setYear(requested);
    setYearReady(true);
  }, []);

  const connected = !!view?.online && !!view.account;
  useEffect(() => {
    if (!connected || pageReady) return;
    void prepareBanquetPage().then(setPageReady);
  }, [connected, pageReady]);

  const reload = useCallback(async (quiet = false, discard?: BanquetView) => {
    if (savingRef.current || (quiet && reading.current)) return;
    const requested = yearRef.current;
    const current = ++version.current;
    reading.current = true;
    if (!quiet) setLoading(true);
    try {
      const next = await refreshBanquet(requested, discard);
      if (current !== version.current) return;
      setView(next);
      setLoadError('');
      if (next.message) {
        setMessage(next.message);
        if (next.online) setError('');
      }
      else if (!next.pending.length) setMessage(previous => previous === 'Saved on this device.' ? 'Changes synced.' : previous);
      if (discard) {
        setError('');
        channelRef.current?.postMessage({ year: requested });
      }
    } catch (reason) {
      if (current !== version.current) return;
      if (reason instanceof BanquetAccessError) setView(null);
      setLoadError(reason instanceof Error ? reason.message : 'Unable to load Banquet Bucks.');
    } finally {
      if (current === version.current) {
        reading.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!yearReady) return;
    yearRef.current = year;
    setView(null);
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
    const refresh = () => { if (document.visibilityState === 'visible') void reload(true); };
    const offline = () => {
      setView(previous => previous && { ...previous, online: false });
      void reload(true);
    };
    const timer = window.setInterval(refresh, POLL_MS);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('offline', offline);
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('banquet-bucks');
    channelRef.current = channel;
    if (channel) channel.onmessage = event => {
      if (event.data?.year === yearRef.current) void reload(true);
    };
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', offline);
      channel?.close();
      channelRef.current = null;
    };
  }, [reload, yearReady]);

  const syncing = !!view?.online && !!view.pending.length && !view.conflict;
  useEffect(() => {
    if (!syncing || saving) return;
    const timer = window.setTimeout(() => void reload(true), 100);
    return () => window.clearTimeout(timer);
  }, [syncing, view, saving, reload]);

  const run = useCallback(async (action: BanquetAction): Promise<boolean> => {
    if (savingRef.current || !view || view.state.year !== yearRef.current) return false;
    const requested = view.state.year;
    ++version.current;
    reading.current = false;
    savingRef.current = true;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      const next = await withBanquetLock(requested, () => submitBanquet(view, action));
      if (yearRef.current === requested) {
        setView(next);
        setLoadError('');
        setMessage(next.message || 'Saved.');
      }
      channelRef.current?.postMessage({ year: requested });
      return true;
    } catch (reason) {
      if (reason instanceof BanquetAccessError) setView(null);
      setError(reason instanceof Error ? reason.message : 'Unable to save the change.');
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
      setLoading(false);
    }
  }, [view]);

  const currentView = view?.state.year === year ? view : null;
  const connection = {
    view: currentView, pageReady, syncing,
    discard: () => currentView?.conflict && void reload(false, currentView),
  };
  const onlineOnly = !!currentView?.online && !currentView.pending.length;
  return { year, setYear, state: currentView?.state, loading, saving, error: error || loadError, message, setError, reload, run, connection, onlineOnly };
}
