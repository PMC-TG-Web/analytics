import type { PreCutoverRebid } from './kpiEstimateOriginals.ts';

export type EstimateRevisionVersion = {
  proposalId: string;
  name: string;
  primary: boolean;
  order?: number | null;
  alternate?: boolean;
  isBaselineCandidate?: boolean;
  /** Procore creation time, never the local mirror row's insertion time. */
  sourceCreatedAt?: string | null;
  updatedAt: string | null;
  hours: number | null;
  sales: number | null;
};
export type EstimateRevisionEvent = {
  date: string;
  kind: 'initial' | 'rebid';
  basis?: 'same-month-primary' | 'original-estimate' | 'first-created-estimate' | 'confirmed-original' | 'unnumbered-estimate' | 'pre-cutover-estimate';
  observedOn?: string;
  hours: number | null;
  sales: number | null;
  previous: EstimateRevisionVersion | null;
  revised: EstimateRevisionVersion | null;
};
const round = (value: number, digits: number) => Number(value.toFixed(digits));
const valid = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0;

/** Owner naming rule: a "#2", "#3", … in an estimate's name marks a later version, never the original. */
export function isNumberedRevisionName(name: string | null | undefined): boolean {
  return [...String(name ?? '').matchAll(/#\s*(\d+)/g)].some(match => Number(match[1]) >= 2);
}

export function estimateRevisionDate(timestamp: string | null): string | null {
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp));
}

/** The original stays in the project's Created Date month. Versions updated
 * within that initial month count the unique primary once. Later revisions
 * always compare with the named original, or the first source-created estimate.
 * Without either, the single estimate whose name has no #2/#3/… is the original.
 * Display order, proposal IDs and local ingestion times cannot establish creation.
 */
export function calculateEstimateRevisions(createdDate: string, versions: EstimateRevisionVersion[], confirmedOriginalId: string | null = null, preCutoverRebid?: PreCutoverRebid) {
  const estimates = versions.filter(version => !version.alternate);
  const primaries = estimates.filter(version => version.primary);
  const primary = primaries.length === 1 ? primaries[0] : null;
  const issues: string[] = [];
  const unavailable = (): EstimateRevisionEvent[] => [{ date: createdDate, kind: 'initial', hours: null, sales: null, previous: null, revised: primary }];
  if (!primary) return { events: unavailable(), issues: ['A unique primary estimate is required.'], primary };
  const confirmed = confirmedOriginalId ? estimates.filter(version => version.proposalId === confirmedOriginalId) : [];
  if (confirmedOriginalId && confirmed.length !== 1) {
    return { events: unavailable(), issues: ['The confirmed original estimate is missing or is not a unique non-alternate estimate; restore its saved source data.'], primary };
  }
  const snapshot = (version: EstimateRevisionVersion) => ({ hours: valid(version.hours) ? round(version.hours!, 4) : null, sales: valid(version.sales) ? round(version.sales!, 2) : null });
  const current = snapshot(primary);
  if (current.hours === null) issues.push('Primary estimate hours are unavailable.');
  if (current.sales === null) issues.push('Primary estimate dollars are unavailable.');
  if (preCutoverRebid) {
    const original = confirmed[0];
    const historical = estimates.filter(version => version.proposalId === preCutoverRebid.proposalId);
    if (!original || historical.length !== 1 || preCutoverRebid.observedOn < createdDate) {
      return { events: unavailable(), issues: [...issues, 'The confirmed pre-cutover rebid needs its original project date and saved estimate versions.'], primary };
    }
    const archived = { ...historical[0], updatedAt: null, hours: preCutoverRebid.hours, sales: preCutoverRebid.sales };
    const prior = snapshot(original);
    const events: EstimateRevisionEvent[] = [
      { date: createdDate, kind: 'initial', basis: 'confirmed-original', ...prior, previous: null, revised: original },
      { date: preCutoverRebid.observedOn, observedOn: preCutoverRebid.observedOn, kind: 'rebid', basis: 'confirmed-original',
        hours: prior.hours === null ? null : round(archived.hours - prior.hours, 4),
        sales: prior.sales === null ? null : round(archived.sales - prior.sales, 2), previous: original, revised: archived },
    ];
    if (primary.proposalId === archived.proposalId && current.hours === archived.hours && current.sales === archived.sales) {
      return { events, issues, primary };
    }
    const date = estimateRevisionDate(primary.updatedAt);
    if (!date || date < preCutoverRebid.observedOn) {
      return { events, issues: [...issues, 'A changed estimate needs a source update on or after the verified historical estimate.'], primary };
    }
    events.push({ date, kind: 'rebid', basis: 'pre-cutover-estimate',
      hours: current.hours === null ? null : round(current.hours - archived.hours, 4),
      sales: current.sales === null ? null : round(current.sales - archived.sales, 2), previous: archived, revised: primary });
    return { events, issues, primary };
  }
  if (estimates.length === 1) {
    return { events: [{ date: createdDate, kind: 'initial' as const, ...current, previous: null, revised: primary }], issues, primary };
  }
  const revisionDate = estimateRevisionDate(primary.updatedAt);
  const revisionMonth = revisionDate?.slice(0, 7);
  // Count the full primary once only in the project's initial month. Editing
  // every version in a later month must never move the original amount there.
  if (revisionDate && revisionMonth && revisionMonth === createdDate.slice(0, 7)
    && estimates.every(version => estimateRevisionDate(version.updatedAt)?.slice(0, 7) === revisionMonth)) {
    const event: EstimateRevisionEvent = { date: createdDate,
      kind: 'initial', basis: 'same-month-primary',
      ...current, previous: null, revised: primary };
    return { events: [event], issues, primary };
  }
  const originals = estimates.filter(version => version.isBaselineCandidate);
  let previous: EstimateRevisionVersion;
  let basis: 'original-estimate' | 'first-created-estimate' | 'confirmed-original' | 'unnumbered-estimate';
  if (confirmed.length === 1) {
    previous = confirmed[0];
    basis = 'confirmed-original';
  } else if (originals.length === 1) {
    previous = originals[0];
    basis = 'original-estimate';
  } else if (originals.length > 1) {
    return { events: unavailable(), issues: [...issues, 'More than one estimate is marked as an original or baseline; the original estimate is ambiguous.'], primary };
  } else {
    const byCreation = estimates.map(version => ({ version, time: Date.parse(version.sourceCreatedAt ?? '') }))
      .sort((a, b) => a.time - b.time);
    if (byCreation.some(row => !Number.isFinite(row.time)) || byCreation[0].time === byCreation[1].time) {
      const unnumbered = estimates.filter(version => !isNumberedRevisionName(version.name));
      if (unnumbered.length !== 1) {
        return { events: unavailable(), issues: [...issues, 'No original estimate is identified, and source creation dates do not identify a unique first estimate.'], primary };
      }
      previous = unnumbered[0];
      basis = 'unnumbered-estimate';
    } else {
      previous = byCreation[0].version;
      basis = 'first-created-estimate';
    }
  }
  if (previous.proposalId === primary.proposalId) {
    return { events: [{ date: createdDate, kind: 'initial' as const, basis, ...current, previous: null, revised: primary }], issues, primary };
  }
  if (!revisionDate || revisionDate < createdDate) {
    return { events: unavailable(), issues: [...issues, 'The primary estimate needs a valid source update date on or after project creation to assign the rebid month.'], primary };
  }
  const prior = snapshot(previous);
  if (prior.hours === null) issues.push('Baseline estimate hours are unavailable; the hour change cannot be calculated.');
  if (prior.sales === null) issues.push('Baseline estimate dollars are unavailable; the dollar change cannot be calculated.');
  return {
    events: [
      { date: createdDate, kind: 'initial' as const, basis, ...prior, previous: null, revised: previous },
      { date: revisionDate, kind: 'rebid' as const, basis,
        hours: current.hours !== null && prior.hours !== null ? round(current.hours - prior.hours, 4) : null,
        sales: current.sales !== null && prior.sales !== null ? round(current.sales - prior.sales, 2) : null,
        previous, revised: primary },
    ], issues, primary,
  };
}
