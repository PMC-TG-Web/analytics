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
type EstimateAmounts = Pick<EstimateRevisionVersion, 'hours' | 'sales'>;
export type EstimateRevisionEvent = {
  date: string;
  kind: 'initial' | 'rebid';
  basis?: 'same-month-maximum' | 'original-estimate' | 'first-created-estimate' | 'confirmed-original' | 'unnumbered-estimate' | 'pre-cutover-estimate';
  observedOn?: string;
  priorHigh?: EstimateAmounts;
  hours: number | null;
  sales: number | null;
  previous: EstimateRevisionVersion | null;
  revised: EstimateRevisionVersion | null;
};
const round = (value: number, digits: number) => Number(value.toFixed(digits));
function amount(value: number | null, digits: number) {
  return value !== null && Number.isFinite(value) && value >= 0 ? round(value, digits) : null;
}

function snapshot(version: EstimateAmounts): EstimateAmounts {
  return { hours: amount(version.hours, 4), sales: amount(version.sales, 2) };
}

function maximum(a: number | null, b: number | null) {
  return a === null ? b : b === null ? a : Math.max(a, b);
}

function highestAmounts(a: EstimateAmounts, b: EstimateAmounts): EstimateAmounts {
  return { hours: maximum(a.hours, b.hours), sales: maximum(a.sales, b.sales) };
}

function increase(value: number | null, prior: number | null, digits: number) {
  return value === null || prior === null ? null : round(Math.max(0, value - prior), digits);
}

/** Owner naming rule: a "#2", "#3", … in an estimate's name marks a later version, never the original. */
export function isNumberedRevisionName(name: string | null | undefined): boolean {
  return [...String(name ?? '').matchAll(/#\s*(\d+)/g)].some(match => Number(match[1]) >= 2);
}

export function estimateRevisionDate(timestamp: string | null): string | null {
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp));
}

/** Attribute the original to Created Date. Dated non-alternate estimate versions
 * then earn only increases above the project's highest known hours and dollars.
 * Compare pre-cutover versions too, so earlier work is never credited twice.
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
  const current = snapshot(primary);
  if (current.hours === null) issues.push('Primary estimate hours are unavailable.');
  if (current.sales === null) issues.push('Primary estimate dollars are unavailable.');
  const historical = preCutoverRebid ? estimates.filter(version => version.proposalId === preCutoverRebid.proposalId) : [];
  if (preCutoverRebid && (!confirmed[0] || historical.length !== 1 || preCutoverRebid.observedOn < createdDate)) {
    return { events: unavailable(), issues: [...issues, 'The confirmed pre-cutover rebid needs its original project date and saved estimate versions.'], primary };
  }
  if (estimates.length === 1) {
    return { events: [{ date: createdDate, kind: 'initial' as const, ...current, previous: null, revised: primary }], issues, primary };
  }
  if (!preCutoverRebid && estimates.every(version => estimateRevisionDate(version.updatedAt)?.slice(0, 7) === createdDate.slice(0, 7))) {
    const highest = estimates.map(snapshot).reduce(highestAmounts);
    const event: EstimateRevisionEvent = { date: createdDate, kind: 'initial', basis: 'same-month-maximum',
      ...highest, previous: null, revised: null };
    return { events: [event], issues, primary };
  }
  const originals = estimates.filter(version => version.isBaselineCandidate);
  let original: EstimateRevisionVersion;
  let basis: NonNullable<EstimateRevisionEvent['basis']>;
  if (confirmed.length === 1) {
    original = confirmed[0];
    basis = 'confirmed-original';
  } else if (originals.length === 1) {
    original = originals[0];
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
      original = unnumbered[0];
      basis = 'unnumbered-estimate';
    } else {
      original = byCreation[0].version;
      basis = 'first-created-estimate';
    }
  }
  const initial = snapshot(original);
  if (initial.hours === null) issues.push('Baseline estimate hours are unavailable.');
  if (initial.sales === null) issues.push('Baseline estimate dollars are unavailable.');
  const events: EstimateRevisionEvent[] = [{ date: createdDate, kind: 'initial', basis, ...initial, previous: null, revised: original }];
  let high = initial;
  let previous = original;

  // An archived observation is dated evidence even when its mirrored proposal
  // has since been edited. Replaying both unchanged would invent a rebid.
  const observations: { date: string; time: number; version: EstimateRevisionVersion; archived?: boolean }[] = [];
  if (preCutoverRebid) {
    observations.push({ date: preCutoverRebid.observedOn, time: -Infinity, archived: true,
      version: { ...historical[0], updatedAt: null, hours: preCutoverRebid.hours, sales: preCutoverRebid.sales } });
  }
  for (const version of estimates) {
    if (version === original) continue;
    const amounts = snapshot(version);
    const isArchivedProposal = preCutoverRebid && version.proposalId === preCutoverRebid.proposalId;
    if (isArchivedProposal && amounts.hours === preCutoverRebid.hours && amounts.sales === preCutoverRebid.sales) continue;
    const date = estimateRevisionDate(version.updatedAt);
    if (!date || date < createdDate || (isArchivedProposal && date < preCutoverRebid.observedOn)) {
      issues.push(`The estimate ${version.name} needs a valid source update date to assign the rebid month.`);
      if (version === primary && !preCutoverRebid) return { events: unavailable(), issues, primary };
      continue;
    }
    observations.push({ date, time: Date.parse(version.updatedAt!), version });
  }
  observations.sort((a, b) => a.date.localeCompare(b.date)
    || a.time - b.time
    || a.version.proposalId.localeCompare(b.version.proposalId));
  for (const { date, version, archived } of observations) {
    const amounts = snapshot(version);
    if (version !== primary && (amounts.hours === null || amounts.sales === null)) {
      issues.push(`The estimate ${version.name} is missing hours or dollars. Its contribution is partial.`);
    }
    const hours = increase(amounts.hours, high.hours, 4);
    const sales = increase(amounts.sales, high.sales, 2);
    if (archived || version.primary || hours !== 0 || sales !== 0) {
      events.push({ date, kind: 'rebid', basis, hours, sales, priorHigh: high, previous, revised: version,
        ...(archived ? { observedOn: date } : {}) });
    }
    high = highestAmounts(high, amounts);
    if (archived) {
      basis = 'pre-cutover-estimate';
      previous = version;
    }
  }
  return { events, issues, primary };
}
