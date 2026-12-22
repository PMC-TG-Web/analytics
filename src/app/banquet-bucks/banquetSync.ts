import { canQueueBanquetAction, VOTING_ACTIONS, type BanquetAction, type BanquetChange, type BanquetState } from '@/lib/banquetBucks';
import { queueBanquetChange, type BanquetBackup } from '@/lib/banquetOffline';

const ACTIVE_ACCOUNT = 'banquet-bucks:active';
const LOGOUT = 'analytics-auth-logout';
const MAX_OFFLINE_MS = 12 * 60 * 60 * 1000;
type Account = { id: string; auction: boolean; logout: string | null; checkedAt: number };
export type BanquetView = BanquetBackup & {
  account: string | null;
  online: boolean;
  message?: string;
};

class Rejected extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export class BanquetAccessError extends Error {}

async function request(year: number, action?: BanquetAction, change?: BanquetChange) {
  const url = action ? '/api/banquet-bucks' : `/api/banquet-bucks?year=${year}`;
  const response = await fetch(url, {
    cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(8000),
    ...(action && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year, action, change }) }),
  });
  if (response.type === 'opaqueredirect' || response.status === 401 || response.status === 403) {
    try { localStorage.removeItem(ACTIVE_ACCOUNT); } catch { /* Storage is unavailable. */ }
    throw new BanquetAccessError('Sign in again with your banquet account to continue.');
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Rejected(body?.error || 'The banquet server is unavailable.', response.status);
  const state: BanquetState = action ? body?.state : body;
  if (state?.year !== year || !Array.isArray(state.participants) || (change && !body.appliedAt)) {
    throw new Error('The server did not confirm the banquet data.');
  }
  return { state, message: body.message as string | undefined, appliedAt: body.appliedAt as string | undefined, headers: response.headers };
}

function activeAccount(): Account | null {
  const value = localStorage.getItem(ACTIVE_ACCOUNT);
  if (!value) return null;
  const account: Account = JSON.parse(value);
  if (account.logout !== localStorage.getItem(LOGOUT) || Date.now() - account.checkedAt > MAX_OFFLINE_MS) return null;
  if (!account.auction && location.pathname !== '/banquet-bucks/voting') return null;
  return account;
}

function logoutSignal() {
  try { return localStorage.getItem(LOGOUT); } catch { return null; }
}

function rememberAccount(headers: Headers, logout: string | null): Account | null {
  const id = headers.get('X-Banquet-Account');
  if (!id || !navigator.locks || !crypto.randomUUID) return null;
  // A slow poll may finish after another tab has signed out.
  if (logout !== logoutSignal()) throw new BanquetAccessError('Sign in again to continue.');
  try {
    const account = { id, auction: headers.get('X-Banquet-Access') === 'auction', logout, checkedAt: Date.now() };
    localStorage.setItem(ACTIVE_ACCOUNT, JSON.stringify(account));
    return account;
  } catch {
    return null;
  }
}

function backupKey(account: Account, year: number) {
  return `banquet-bucks:v1:${account.id}:${year}`;
}

function readBackup(account: Account, year: number): BanquetBackup | null {
  const raw = localStorage.getItem(backupKey(account, year));
  if (!raw) return null;
  const backup: BanquetBackup = JSON.parse(raw);
  if (backup.state?.year !== year || !Array.isArray(backup.state.participants) || !Array.isArray(backup.pending)) {
    throw new Error('The banquet backup is unreadable. Use another connected browser to check the saved roster.');
  }
  return backup;
}

function writeBackup(account: Account, backup: BanquetBackup) {
  try {
    localStorage.setItem(backupKey(account, backup.state.year), JSON.stringify(backup));
  } catch {
    throw new Error('Browser storage is full or blocked. Free space and press Refresh before continuing.');
  }
}

// One writer per banquet across tabs. The request ID is durable before the first POST so a
// closed tab or a response lost after commit can retry the same operation safely.
export async function withBanquetLock<T>(year: number, work: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return work();
  return await navigator.locks.request(`banquet-bucks:${year}`, work);
}

function saved(state: BanquetState): BanquetBackup {
  return { state, pending: [], syncedAt: Date.now() };
}

function confirmedView(state: BanquetState, account: Account | null, message?: string): BanquetView {
  const backup = saved(state);
  if (account) {
    try { writeBackup(account, backup); } catch { account = null; }
  }
  return { ...backup, online: true, account: account?.id ?? null, message };
}

// Sync one entry at a time. Keep showing the complete local balances until the last
// acknowledgement. Each acknowledgement advances the version for the next replay.
async function sendFirst(account: Account, backup: BanquetBackup, original?: BanquetBackup): Promise<BanquetView> {
  const [entry, ...rest] = backup.pending;
  const { year, updatedAt } = backup.state;
  const checkVersion = !original || entry.action.type === 'undoItem' || entry.action.type === 'undoGame';
  const change = { id: entry.id, account: account.id, expectedUpdatedAt: checkVersion && updatedAt ? updatedAt : undefined };
  let result: Awaited<ReturnType<typeof request>>;
  try {
    result = await request(year, entry.action, change);
  } catch (error) {
    if (error instanceof BanquetAccessError) {
      if (original) writeBackup(account, original);
      throw error;
    }
    if (error instanceof Rejected && error.status < 500 && ![408, 429].includes(error.status)) {
      if (original) {
        writeBackup(account, original);
        throw error;
      }
      const blocked = { ...backup, conflict: error.message };
      writeBackup(account, blocked);
      return { ...blocked, account: account.id, online: true };
    }
    return { ...backup, account: account.id, online: false, message: 'Saved on this device.' };
  }
  const next = rest.length
    ? { ...backup, state: { ...backup.state, updatedAt: result.appliedAt }, pending: rest, syncedAt: Date.now() }
    : saved(result.state);
  writeBackup(account, next);
  return { ...next, account: account.id, online: true, message: original ? result.message : 'Changes synced.' };
}

async function reconcile(year: number, result: Awaited<ReturnType<typeof request>>, logout: string | null, discard?: BanquetView): Promise<BanquetView> {
  const account = rememberAccount(result.headers, logout);
  const backup = account && readBackup(account, year);
  if (discard) {
    if (!account || account.id !== discard.account || !backup?.conflict ||
      backup.pending.map(p => p.id).join() !== discard.pending.map(p => p.id).join()) {
      throw new Error('The backup changed. Refresh and review it again.');
    }
    const server = saved(result.state);
    writeBackup(account, server);
    return { ...server, account: account.id, online: true, message: 'Loaded the server copy.' };
  }
  if (!backup?.pending.length) {
    // A sale in another tab can finish while this poll is in flight.
    if (backup?.state.updatedAt && (!result.state.updatedAt || backup.state.updatedAt > result.state.updatedAt)) {
      return { ...backup, account: account.id, online: true };
    }
    return confirmedView(result.state, account);
  }
  if (backup.conflict) return { ...backup, account: account.id, online: true };
  return sendFirst(account, backup);
}

export async function refreshBanquet(year: number, discard?: BanquetView): Promise<BanquetView> {
  // Probe the network outside the lock. A stalled Wi-Fi request must not block offline entries.
  const logout = logoutSignal();
  let result: Awaited<ReturnType<typeof request>>;
  try {
    if (!navigator.onLine) throw new Error('Offline');
    result = await request(year);
  } catch (error) {
    if (error instanceof BanquetAccessError) throw error;
    if (discard) throw new Error('Reconnect before loading the server copy.');
    return withBanquetLock(year, async () => {
      const account = activeAccount();
      const backup = account && readBackup(account, year);
      if (!backup) throw new BanquetAccessError('Offline. Connect and open this banquet year to prepare a backup.');
      return { ...backup, account: account.id, online: false };
    });
  }
  return withBanquetLock(year, () => reconcile(year, result, logout, discard));
}

export async function submitBanquet(view: BanquetView, action: BanquetAction): Promise<BanquetView> {
  const year = view.state.year;
  const account = view.account ? activeAccount() : null;
  if (view.account && account?.id !== view.account) throw new BanquetAccessError('Reconnect and sign in with the original banquet account.');
  const backup = account && readBackup(account, year);
  if (backup?.conflict) throw new Error('Review the unsynced changes first.');
  if (account && !account.auction && !VOTING_ACTIONS.includes(action.type)) throw new Error('Auction access is required.');
  if (!account || !backup || !canQueueBanquetAction(action)) {
    if (!navigator.onLine || !view.online || backup?.pending.length) throw new Error('Reconnect and sync pending changes first.');
    const result = await request(year, action);
    return confirmedView(result.state, account, result.message);
  }
  if ((action.type === 'undoItem' || action.type === 'undoGame') &&
      (backup.state.updatedAt !== view.state.updatedAt || backup.pending.at(-1)?.id !== view.pending.at(-1)?.id)) {
    throw new Error('The banquet changed. Refresh and check the entry before undoing it.');
  }
  const queued = queueBanquetChange(backup, action);
  writeBackup(account, queued);
  const online = navigator.onLine && view.online;
  if (!online || backup.pending.length) return { ...queued, account: account.id, online, message: 'Saved on this device.' };
  return sendFirst(account, queued, backup);
}
