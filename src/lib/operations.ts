import { classifyUsageRecord, latestUsageRecords, usagePeriod, type UsageRecord } from './projectUsageReport.ts';
import { classifyProjectUsageItem } from './projectUsageClassification.ts';
import { calculateWeightedCompletion, classifyProductivityCompletionLine, normalizeProductivityCompletionUom } from './productivityWeightedCompletion.ts';
import { isProductionTrackingLine } from './procore/commitmentTracking.ts';
import { billProjectExclusion } from './qboBillProjectPolicy.ts';
import { isRebarUsage, rebarUsageDescription } from './rebarUsage.ts';
import { moneyRound, type CostGroup, type OperationsDay } from './operationsSummary.ts';

export type OperationsPlan = {
  projectId: string; holderId: string; lineItemId: string;
  costCode: string | null; description: string | null; costType: string | null; uom: string | null;
  expectedQuantity: number; usedQuantity: number;
};
export type OperationsJob = {
  projectId: string; projectName: string; projectNumber: string;
  sold: number | null; basis: string; changes: number;
};
export type OperationsRate = { rate: number; source: string };
export type OperationsPrice = (record: UsageRecord, group: CostGroup, unit: string) => OperationsRate | null;

export function operationsPeriod(from: string, through: string) {
  const period = usagePeriod(from, through);
  if (!from || !through || Date.parse(through) - Date.parse(from) > 30 * 86400000) {
    throw new Error('Choose a start and end date up to 31 days apart, including both dates.');
  }
  return period;
}

type Sale = { procoreProjectId?: string | null; sales: number; approvedChangeOrderAmount: number; projectArchived: boolean };
export function operationsSoldValue(projectId: string, estimates: Sale[], contracts: Map<string, number | null>) {
  const linked = estimates.filter(e => e.procoreProjectId === projectId);
  const active = linked.filter(e => !e.projectArchived);
  const candidates = active.length ? active : linked;
  const proposal = candidates.length === 1 ? candidates[0] : null;
  const prime = contracts.get(projectId);
  const base = prime > 0 ? prime : proposal?.sales;
  const changes = proposal?.approvedChangeOrderAmount ?? 0;
  const value = moneyRound(base + changes);
  return {
    sold: candidates.length <= 1 && base > 0 && Number.isFinite(value) && value > 0 ? value : null,
    basis: candidates.length > 1 ? 'Conflicting estimate links' : prime > 0 ? 'Prime contract' : 'Bid / estimate',
    changes,
  };
}

const lineKey = (row: { holderId: string | null; lineItemId: string | null }) => JSON.stringify([row.holderId, row.lineItemId]);
const codeKey = (row: UsageRecord) => row.costCode?.trim().replace(/\.L$/i, '') || '';
const billing = (row: UsageRecord) => /billing file/i.test(row.holderTitle || '');

function productionKind(row: OperationsPlan | UsageRecord) {
  if (isProductionTrackingLine(row)) return null;
  const item = classifyProjectUsageItem({ ...row, quantity: 1 });
  if (item && item.kind !== 'materials') return null;
  if (!item && !/^(m|materials?|con|concrete|o|other)$/i.test(row.costType || '')) return null;
  const kind = classifyProductivityCompletionLine(row);
  if (kind === 'other' || !row.uom?.trim()) return null;
  if (kind === 'rebar' && !isRebarUsage(rebarUsageDescription(row.description || '', row.costCode))) return null;
  if (kind === 'concrete' && (!/^(cy|ea|each|cu\.?\s*yd|cubic\s*yards?)$/i.test(row.uom)
    || /\b(?:chairs?|dowels?|bollards?$|expansion|mesh|pumping|sealer|accessories)\b/i.test(row.description || ''))) return null;
  return kind;
}

export function operationsRecords(companyId: string, records: UsageRecord[], from: string, through: string) {
  return latestUsageRecords(companyId, records).filter(r => !r.deletedAt && r.date >= from && r.date <= through
    && !/^(deleted|void|voided)$/i.test(r.status?.trim() || '') && !billing(r) && !billProjectExclusion(companyId, r.projectId)
    && r.quantity !== 0 && !isProductionTrackingLine(r));
}

// The opening quantities already include approved use before the first day.
// The same current PO plan and sold value apply to both endpoints of each day.
export function operationsJobDays(job: OperationsJob, plan: OperationsPlan[], records: UsageRecord[], price: OperationsPrice) {
  const lines = plan.filter(l => l.projectId === job.projectId && l.expectedQuantity > 0 && productionKind(l))
    .map(l => ({ ...l }));
  const byLine = new Map(lines.map(l => [lineKey(l), l]));
  const days = new Map<string, UsageRecord[]>();
  for (const row of records) {
    if (row.projectId !== job.projectId) continue;
    if (!days.has(row.date)) days.set(row.date, []);
    days.get(row.date).push(row);
  }
  const result: OperationsDay[] = [];
  let before = calculateWeightedCompletion({ lines });
  for (const date of [...days.keys()].sort()) {
    const entries = days.get(date);
    const issues = new Set<string>(), notes = new Set<string>();
    const costs = new Map<string, OperationsDay['lines'][number]>();
    const cards = new Map<string, number>(), logged = new Map<string, number>();
    let hours = 0, employeeHours = 0, cardHours = 0, concrete = 0;
    if (!job.sold) issues.add(job.basis === 'Conflicting estimate links' ? job.basis : 'Missing sold value');
    if (before.ratio == null) issues.add('No planned concrete or reinforcing quantity');

    for (const r of entries) {
      if (r.source === 'Timecard' && r.quantity > 0 && !classifyUsageRecord(r).subcontractor) {
        cards.set(codeKey(r), (cards.get(codeKey(r)) || 0) + r.quantity);
      }
    }
    for (const row of entries) {
      const qty = row.quantity;
      const label = row.description || row.costCode || 'Unidentified item';
      if (row.source === 'Daily log' && row.status?.trim().toLowerCase() !== 'approved') {
        issues.add('Daily log awaiting approval');
        continue;
      }
      if (qty == null || !Number.isFinite(qty) || qty < 0) {
        issues.add('Check missing or negative hours / quantity');
        continue;
      }
      const usage = classifyUsageRecord(row);
      if (usage.kind === 'review') {
        issues.add(`Check PO coding or unit for ${label}`);
        continue;
      }
      if (usage.subcontractor) {
        issues.add('Subcontractor hours need a verified cost');
        continue;
      }
      const labor = usage.kind === 'labor';
      const kind = labor ? null : productionKind(row);
      const group: CostGroup = labor ? 'Labor' : kind === 'concrete' ? 'Concrete' : kind === 'rebar' ? 'Reinforcing'
        : usage.kind === 'materials' ? 'Materials' : 'Other';
      if (labor && row.source === 'Daily log' && cards.has(codeKey(row))) {
        logged.set(codeKey(row), (logged.get(codeKey(row)) || 0) + qty);
        continue;
      }
      if (labor) hours += qty;
      if (labor && row.source === 'Timecard') cardHours += qty;
      if (kind === 'concrete') concrete += qty;
      if (kind) {
        const line = byLine.get(lineKey(row));
        if (line && productionKind(line) === kind && normalizeProductivityCompletionUom(line)?.toLowerCase() === normalizeProductivityCompletionUom(row)?.toLowerCase()) {
          line.usedQuantity += qty;
          if (line.usedQuantity > line.expectedQuantity) notes.add('Use exceeds a planned quantity');
        } else {
          notes.add(`No matching planned quantity for ${label}`);
          if (!lines.some(l => productionKind(l) === kind)) issues.add(`Missing ${kind} plan`);
        }
      }
      const unit = labor ? 'HR' : kind ? normalizeProductivityCompletionUom(row)?.toUpperCase() : usage.unit;
      const chosen = price(row, group, unit || '');
      const rated = chosen && Number.isFinite(chosen.rate) && chosen.rate > 0;
      if (!rated) issues.add(`Missing price for ${labor ? row.costCode || 'labor' : label}`);
      if (rated && chosen.source === 'Employee') employeeHours += qty;
      // Aggregate labor at project/day level. No worker identifiers, individual
      // timecard amounts, or rate fields belong in the GM response.
      const description = labor ? 'Crew hours' : label;
      const key = labor ? 'Labor' : lineKey(row);
      const item = costs.get(key) || { group, description, quantity: 0, unit: unit || '—', amount: 0, source: labor ? 'Hourly rates' : chosen?.source || 'Unpriced' };
      item.quantity += qty;
      if (rated) item.amount = moneyRound(item.amount + moneyRound(qty * chosen.rate));
      costs.set(key, item);
      if (!rated) item.source = 'Incomplete';
    }
    for (const [code, logHours] of logged) {
      notes.add('Timecards replace same-code log hours');
      if (!code || Math.abs(logHours - cards.get(code)) > 0.001) issues.add(`Check overlapping hours for ${code || 'uncoded labor'}`);
    }
    const after = calculateWeightedCompletion({ lines });
    const revenue = before.ratio == null || after.ratio == null || job.sold == null ? null
      : moneyRound(moneyRound(job.sold * after.ratio) - moneyRound(job.sold * before.ratio));
    const progress = after.breakdown.map((item, i) => ({ category: item.category, before: before.breakdown[i].ratio, after: item.ratio, weight: item.weight }));
    if (revenue > 0 && !hours) notes.add('No labor recorded for this production');
    if (progress.some(p => p.before === 1 && (p.category === 'concrete' ? concrete > 0 : [...costs.values()].some(c => c.group === 'Reinforcing')))) {
      notes.add('Progress already at 100%. Check the plan for additional scope.');
    }
    const costLines = [...costs.values()];
    result.push({
      ...job, date, start: before.ratio, end: after.ratio, progress, revenue,
      cost: moneyRound(costLines.reduce((sum, c) => sum + c.amount, 0)), hours, employeeHours, cardHours, concrete,
      lines: costLines, issues: [...issues], notes: [...notes],
    });
    before = after;
  }
  return result;
}
