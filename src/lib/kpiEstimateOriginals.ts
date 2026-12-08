export const KPI_ESTIMATE_ORIGINALS_KEY = 'kpi-estimates:confirmed-originals';
export const KPI_ESTIMATE_PROCESS_START = '2026-10-01';

export type PreCutoverRebid = {
  proposalId: string;
  observedOn: string;
  hours: number;
  sales: number;
};

export type ConfirmedEstimateOriginal = {
  companyId: string;
  bidBoardId: string;
  proposalId: string;
  confirmedAt: string;
  confirmedBy: string;
  preCutoverRebid?: PreCutoverRebid;
};
export type ConfirmedEstimateOriginals = { version: 1; originals: ConfirmedEstimateOriginal[] };

/** Confirmations are reporting policy, separate from replaceable Procore mirrors. */
export function parseConfirmedEstimateOriginals(value: string | null): ConfirmedEstimateOriginals {
  if (value === null) return { version: 1, originals: [] };
  const parsed = JSON.parse(value) as ConfirmedEstimateOriginals;
  if (parsed?.version !== 1 || !Array.isArray(parsed.originals)) throw new Error('Invalid confirmed estimate originals.');
  const sources = new Set<string>();
  for (const row of parsed.originals) {
    if (!row || [row.companyId, row.bidBoardId, row.proposalId].some(id => typeof id !== 'string' || !/^\d+$/.test(id))
      || typeof row.confirmedAt !== 'string' || !Number.isFinite(Date.parse(row.confirmedAt))
      || typeof row.confirmedBy !== 'string' || !row.confirmedBy.trim()) throw new Error('Invalid estimate original confirmation.');
    const rebid = row.preCutoverRebid;
    if (rebid !== undefined) {
      if (!rebid || typeof rebid.proposalId !== 'string' || !/^\d+$/.test(rebid.proposalId) || rebid.proposalId === row.proposalId
        || typeof rebid.observedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rebid.observedOn)
        || !Number.isFinite(Date.parse(rebid.observedOn)) || new Date(rebid.observedOn).toISOString().slice(0, 10) !== rebid.observedOn
        || rebid.observedOn >= KPI_ESTIMATE_PROCESS_START
        || ![rebid.hours, rebid.sales].every(value => Number.isFinite(value) && value >= 0)
        || Number(rebid.hours.toFixed(4)) !== rebid.hours || Number(rebid.sales.toFixed(2)) !== rebid.sales) {
        throw new Error('Invalid confirmed pre-cutover rebid.');
      }
    }
    const key = `${row.companyId}:${row.bidBoardId}`;
    if (sources.has(key)) throw new Error('Duplicate estimate original confirmation.');
    sources.add(key);
  }
  return parsed;
}

/** Append new confirmations; retain the original audit and reject replacement. */
export function mergeConfirmedEstimateOriginals(existing: ConfirmedEstimateOriginals, incoming: ConfirmedEstimateOriginals): ConfirmedEstimateOriginals {
  const originals = new Map(existing.originals.map(row => [`${row.companyId}:${row.bidBoardId}`, row]));
  for (const row of incoming.originals) {
    const key = `${row.companyId}:${row.bidBoardId}`;
    const previous = originals.get(key);
    if (previous && previous.proposalId !== row.proposalId) throw new Error('This project already has a different confirmed original.');
    if (previous && row.preCutoverRebid) {
      const next = row.preCutoverRebid;
      const prior = previous.preCutoverRebid;
      if (prior && (prior.proposalId !== next.proposalId || prior.observedOn !== next.observedOn || prior.hours !== next.hours || prior.sales !== next.sales)) {
        throw new Error('This project already has a different confirmed pre-cutover rebid.');
      }
      if (!prior) originals.set(key, { ...previous, preCutoverRebid: next });
    }
    if (!previous) originals.set(key, row);
  }
  return { version: 1, originals: [...originals.values()].sort((a, b) => a.companyId.localeCompare(b.companyId) || a.bidBoardId.localeCompare(b.bidBoardId)) };
}

export function confirmedEstimateOriginalId(originals: ConfirmedEstimateOriginal[], companyId: string, bidBoardId: string): string | null {
  return originals.find(row => row.companyId === companyId && row.bidBoardId === bidBoardId)?.proposalId ?? null;
}
