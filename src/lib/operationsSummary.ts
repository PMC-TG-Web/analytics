export type CostGroup = 'Labor' | 'Concrete' | 'Reinforcing' | 'Materials' | 'Other';
export type CostLine = {
  group: CostGroup; description: string; quantity: number; unit: string;
  amount: number | null; source: string;
};
export type OperationsDay = {
  date: string; projectId: string; projectName: string; projectNumber: string;
  sold: number | null; basis: string; changes: number;
  start: number | null; end: number | null;
  progress: { category: string; before: number; after: number; weight: number }[];
  revenue: number | null; cost: number; hours: number; employeeHours: number; cardHours: number;
  concrete: number; lines: CostLine[]; issues: string[]; notes: string[];
};
export type OperationsReport = {
  from: string; through: string; days: OperationsDay[];
  catalogAt: string | null; latestEntryAt: string | null; loadedAt: string;
};

export const moneyRound = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Only compare revenue with costs for exactly the same job-days. Zero-earned
// prep costs reduce profit even though that day's standalone margin is undefined.
export function summarizeOperations(rows: OperationsDay[]) {
  let earned = 0, costs = 0, excludedCost = 0, count = 0, hours = 0, concrete = 0, employeeHours = 0, cardHours = 0;
  const groups: Record<CostGroup, number> = { Labor: 0, Concrete: 0, Reinforcing: 0, Materials: 0, Other: 0 };
  for (const day of rows) {
    if (day.revenue == null || day.issues.length) {
      excludedCost += day.cost;
      continue;
    }
    count++;
    earned += day.revenue;
    costs += day.cost;
    hours += day.hours;
    employeeHours += day.employeeHours;
    cardHours += day.cardHours;
    concrete += day.concrete;
    for (const line of day.lines) groups[line.group] += line.amount ?? 0;
  }
  const revenue = count ? moneyRound(earned) : null;
  const cost = count ? moneyRound(costs) : null;
  const profit = count ? moneyRound(revenue - cost) : null;
  return {
    revenue, cost, profit, margin: revenue > 0 ? profit / revenue : null,
    groups, count, hours, employeeHours, cardHours, concrete,
    excluded: rows.length - count, excludedCost: moneyRound(excludedCost),
  };
}
