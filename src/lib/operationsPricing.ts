import { loadEstimatingCostCodeCatalog } from './estimatingCostCodeCrosswalk.ts';
import { mappedCatalogPrice, type SavedCatalogMapping } from './qboCatalogMapping.ts';
import { catalogUnit, type CatalogPrice } from './qboCostCatalog.ts';
import { aggregateDirectCostLabor } from './qboDirectCostLabor.ts';
import { classifyUsageRecord, type UsageRecord } from './projectUsageReport.ts';
import type { OperationsPrice } from './operations.ts';

type Detail = {
  projectId: string; holderId: string; lineItemId: string; unitCost: number | null;
  catalogItemId: string | null; wbsCode: string | null;
};
type Budget = { projectId: string; code: string; unit: string; rate: number };
type Mapping = SavedCatalogMapping & { projectId: string; lineItemId: string };

export function operationsPricing(params: {
  records: UsageRecord[]; catalog: CatalogPrice[]; employeeRates: Map<string, number>;
  details: Detail[]; mappings: Mapping[]; budgets: Budget[];
}): OperationsPrice {
  const { catalog, employeeRates } = params;
  const crosswalk = loadEstimatingCostCodeCatalog();
  const rates = catalog.filter(c => c.type === 'LABOR' && c.uom === 'hr').map(c => ({
    costCode: c.costCode, rate: c.laborRate, lineItemId: c.itemId, updatedAt: '',
  }));
  // Use Direct Costs' category, SOG, travel and PM selection rules. Only the
  // selected unit rate is used here. A named employee rate can supersede it.
  const labor = params.records.filter(r => classifyUsageRecord(r).kind === 'labor').map(r => ({
    procoreId: r.source + r.id, date: new Date(r.date), hours: r.quantity, totalHoursWorked: null,
    costCodeFullCode: r.costCode, costCodeName: r.description, updatedAt: new Date(r.updatedAt),
  }));
  const hourly = new Map(aggregateDirectCostLabor(labor, rates).rows.map(r => [r.costCode, Number(r.unitCost)]));
  return (row, group, unit) => {
    const code = (row.costCode || '').trim().replace(/\.L$/i, '');
    const isLabor = group === 'Labor';
    if (isLabor) {
      const rate = row.source === 'Timecard' && employeeRates.get(row.id);
      if (rate > 0) return { rate: Number(rate), source: 'Employee' };
      if (hourly.get(code) > 0) return { rate: hourly.get(code), source: 'Standard labor' };
    }
    const details = params.details.filter(d => d.projectId === row.projectId && d.lineItemId === row.lineItemId && d.holderId === row.holderId);
    const detail = details.length === 1 ? details[0] : null;
    if (!isLabor) {
      if (!unit || !detail) return null;
      const mapping = params.mappings.find(m => m.projectId === row.projectId && m.lineItemId === row.lineItemId);
      const match = mappedCatalogPrice({ ...row, catalogItemId: detail.catalogItemId, costType: 'Materials' }, catalog, crosswalk, mapping);
      const compatible = match.evidence && [catalogUnit(unit), catalogUnit(row.uom || '')].includes(catalogUnit(match.evidence.uom));
      if (compatible && match.unitCost > 0) return { source: 'Catalog', rate: match.unitCost };
      if (mapping?.catalogItemId || detail.catalogItemId) return null;
      if (detail.unitCost > 0) return { source: 'PO', rate: detail.unitCost };
    }
    // Never apply a lump-sum or blended price to hours, or mix cost types.
    const wbs = isLabor && code ? code + '.L' : detail?.wbsCode;
    if (!wbs || !unit) return null;
    const budgets = params.budgets.filter(b => b.projectId === row.projectId && b.code === wbs && catalogUnit(b.unit) === catalogUnit(unit));
    if (budgets.length === 1 && budgets[0].rate > 0) return { source: 'Budget', rate: budgets[0].rate };
    return null;
  };
}
