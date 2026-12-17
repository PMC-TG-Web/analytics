import { assertBillProjectEligible } from './qboBillProjectPolicy';
import { projectManagementPrice } from './qboProjectManagementRate.js';
import { projectPrice } from './qboBillLineRules';
import { catalogSourceSignature } from './qboCatalogMapping';
import { prisma } from './prisma';
import { aggregateDirectCosts, directCostMonth, DIRECT_COST_VENDOR } from './qboDirectCosts';
import { Prisma } from '@prisma/client';
import { aggregateDirectCostLabor } from './qboDirectCostLabor';
import { loadQboDirectCostLaborRates } from './loadQboDirectCostLaborRates';
import { loadQboCostCatalog } from './loadQboCostCatalog';
import { catalogSnapshotIssue, type BillCatalogSnapshot } from './qboCostCatalog';
import { purchasePriceFallback, mappedCatalogPrice, duplicateCatalogSourceIds } from './qboCatalogMapping';
import { applyCatalogLaborCoding, applyDirectCostCoding, isFoodCost } from './qboDirectCostCoding';
import { foodTotalLine } from './qboFoodTotal';
import { loadEstimatingCostCodeCatalog } from './estimatingCostCodeCrosswalk';
import { isProductionTrackingLine } from './procore/commitmentTracking';

export async function loadQboDirectCosts(companyId: string, projectId: string, month: string, catalogSnapshot?: BillCatalogSnapshot | null) {
  if (!/^\d+$/.test(companyId) || !/^\d+$/.test(projectId)) throw new Error('Company and Procore project IDs are required.');
  assertBillProjectEligible(companyId, projectId);
  const { start, end } = directCostMonth(month);
  const project = await prisma.pmcProject.findUnique({ where: { companyId_procoreProjectId: { companyId, procoreProjectId: projectId } } });
  if (!project) throw new Error('Project not found in the selected company.');
  const catalog = catalogSnapshot === undefined ? await loadQboCostCatalog(companyId) : catalogSnapshot;
  const catalogIssue = catalogSnapshotIssue(catalog, companyId);
  // Procore log dates are persisted as midnight UTC date-only values, not instants in local time.
  const [logs, items, aliases, timecards, laborRates, catalogMappings, foodLedger, lineRules] = await Promise.all([
    prisma.productivityLog.findMany({ where: { procoreCompanyId: companyId, procoreProjectId: projectId, procoreDeletedAt: null, date: { gte: start, lt: end } },
      select: { id: true, procoreId: true, date: true, status: true, quantityUsed: true, lineItemId: true, lineItemDescription: true, lineItemHolderTitle: true, lineItemHolderNumber: true, lineItemHolderId: true, lineItemHolderType: true, updatedAt: true } }),
    prisma.purchaseOrderLineItemContractDetail.findMany({ where: { procoreCompanyId: companyId, procoreProjectId: projectId },
      select: { procoreId: true, description: true, uom: true, unitCost: true, updatedAt: true, costCode: true, costType: true, wbsCode: true, customFields: true, procorePurchaseOrderContractId: true, purchaseOrderContract: { select: { number: true, title: true } } } }),
    prisma.$queryRaw<{ source_line_item_id: string; target_line_item_id: string }[]>`SELECT source_line_item_id, target_line_item_id FROM analytics_po_line_aliases WHERE company_id=${companyId} AND procore_project_id=${projectId}`,
    prisma.timecardEntry.findMany({ where: { procoreCompanyId: companyId, procoreProjectId: projectId, procoreDeletedAt: null, date: { gte: start, lt: end } }, select: { procoreId: true, date: true, hours: true, totalHoursWorked: true, costCodeFullCode: true, costCodeName: true, updatedAt: true, party: true, partyName: true } }),
    loadQboDirectCostLaborRates(companyId, projectId, catalog),
    prisma.qboCostCatalogMapping.findMany({ where: { companyId, projectId } }),
    prisma.$transaction([
      prisma.qboBillFoodTotal.findUnique({ where: { companyId_projectId_month: { companyId, projectId, month } } }),
      prisma.qboBillFoodEntry.findMany({ where: { companyId, projectId, month }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    ], { isolationLevel: 'RepeatableRead' }),
    prisma.qboBillLineRule.findMany({ where: { companyId, projectId } }),
  ]);
  const rulesByKey = new Map(lineRules.map(rule => [rule.lineKey, rule]));
  const ignored = new Set(lineRules.filter(rule => rule.ignored).map(rule => rule.lineKey));
  const [savedFood, foodEntries] = foodLedger;
  const foodLedgerMismatch = !new Prisma.Decimal(savedFood?.amount || 0).eq(foodEntries.reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0)));
  const mappingByLine = new Map(catalogMappings.map(mapping => [mapping.lineItemId, mapping]));
  const crosswalk = loadEstimatingCostCodeCatalog();
  const aliasByLine = new Map(aliases.map(a => [a.source_line_item_id, a.target_line_item_id]));
  const activeLineIds = new Set(logs.filter(log => log.status?.toLowerCase() === 'approved' && Number(log.quantityUsed) > 0 && !/billing file/i.test(log.lineItemHolderTitle || '')).map(log => aliasByLine.get(log.lineItemId || '') || log.lineItemId));
  // Production quantities are field progress only. Keep the original zero
  // price out of catalog matching, operator pricing rules and bill lines.
  const trackingIds = new Set(items.filter(item => item.procoreId && item.unitCost === 0 && isProductionTrackingLine(item))
    .map(item => item.procoreId!));
  const billLogs = logs.filter(log => !trackingIds.has(aliasByLine.get(log.lineItemId || '') || log.lineItemId || ''));
  const codedItems = items.filter(item => !trackingIds.has(item.procoreId || ''))
    .map(item => applyCatalogLaborCoding(applyDirectCostCoding(item), catalogIssue ? [] : catalog!.items));
  const foodIds = new Set(codedItems.filter(item => item.procoreId && isFoodCost(item)).map(item => item.procoreId!));
  const knownItems = new Map(codedItems.map(item => [item.procoreId, item]));
  const isFoodLog = (log: typeof logs[number]) => {
    const id = aliasByLine.get(log.lineItemId || '') || log.lineItemId;
    return foodIds.has(id || '') || (!knownItems.has(id) && isFoodCost({ description: log.lineItemDescription }));
  };
  const foodLogCount = logs.filter(log => isFoodLog(log) && log.status?.toLowerCase() === 'approved' && !/billing file/i.test(log.lineItemHolderTitle || '')).length;
  const foodTotal = savedFood ? { amount: savedFood.amount.toFixed(2), revision: savedFood.revision, updatedBy: savedFood.updatedBy, updatedAt: savedFood.updatedAt.toISOString() } : null;
  const foodLine = foodTotalLine(companyId, projectId, month, foodTotal);
  const duplicateIds = duplicateCatalogSourceIds(codedItems.filter(item => activeLineIds.has(item.procoreId)));
  const pricedItems = codedItems.filter(item => !isFoodCost(item) && !ignored.has(item.procoreId || '')).map(item => {
    const fixedPrice = projectManagementPrice(item);
    if (fixedPrice) return { ...item, costCode: fixedPrice.costCode, uom: fixedPrice.uom, fixedPrice, poPrice: null, projectPrice: null, catalogPrice: null, pricingIssue: null, unitCost: Number(fixedPrice.unitCost) };
    const raw = item.customFields as { cost_item?: { id?: string | number }; cost_item_id?: string | number } | null;
    const catalogItemId = raw?.cost_item?.id || raw?.cost_item_id;
    const override = projectPrice(item, rulesByKey.get(item.procoreId || ''));
    if (override) return { ...item, poPrice: null, unitCost: override.unitCost ?? null, pricingIssue: override.issue ?? null, projectPrice: override.evidence ?? null, catalogPrice: null };
    const poFallback = !catalogIssue ? purchasePriceFallback({ ...item, catalogItemId: catalogItemId ? String(catalogItemId) : null }, catalog!.items, crosswalk, mappingByLine.get(item.procoreId || ''), companyId, projectId) : null;
    if (poFallback) return { ...item, projectPrice: null, poPrice: poFallback.evidence, catalogPrice: null, pricingIssue: null, unitCost: poFallback.unitCost };
    const price = catalogIssue ? { unitCost: null, evidence: null, issue: catalogIssue }
      : mappedCatalogPrice({ ...item, catalogItemId: catalogItemId ? String(catalogItemId) : null }, catalog!.items, crosswalk, mappingByLine.get(item.procoreId || ''), !duplicateIds.has(item.procoreId || ''));
    return { ...item, poPrice: null, projectPrice: null, unitCost: price.unitCost, pricingIssue: price.issue, catalogPrice: price.evidence, updatedAt: catalog ? new Date(catalog.fetchedAt) : item.updatedAt };
  });
  const summary = aggregateDirectCosts(billLogs.filter(log => !isFoodLog(log) && !ignored.has(aliasByLine.get(log.lineItemId || '') || log.lineItemId || '')).map(log => ({ ...log, id: log.procoreId || log.id })), pricedItems, aliasByLine);
  const visibleItems = new Set([...summary.lines.map(line => line.procoreLineItemId), ...summary.issueSources.map(source => source.catalogLineItemId)]);
  const includedTimecards = timecards.filter(t => !ignored.has(`labor:${(t.costCodeFullCode || '').trim().replace(/\.L$/i, '') || '(unassigned)'}`));
  const labor = aggregateDirectCostLabor(includedTimecards, laborRates.rates);
  // Both sources are additive. Keep their identities and price evidence separate;
  // the QBO host combines compatible labor rows by cost code after validation.
  const needsCatalogLabor = labor.rows.some(row => !projectManagementPrice({ costCode: row.costCode, costType: 'Labor', uom: 'hr' }));
  const issues = [...(foodLedgerMismatch ? ['Food ledger and saved total do not agree. Review the Food entries before posting.'] : []), ...summary.issues, ...labor.issues, ...(needsCatalogLabor && laborRates.issue ? [laborRates.issue] : [])];
  const ruleSources = [
    ...codedItems.filter(item => item.procoreId && (activeLineIds.has(item.procoreId) || rulesByKey.has(item.procoreId)) && !isFoodCost(item)).map(item => ({ lineKey:item.procoreId!, description:item.description || 'Unnamed item', costCode:item.costCode, costType:item.costType, uom:item.uom, allowPrice:!projectManagementPrice(item) })),
    ...[...new Map(timecards.map(t => { const code=(t.costCodeFullCode || '').trim().replace(/\.L$/i, '') || '(unassigned)'; return [code,{lineKey:`labor:${code}`,description:t.costCodeName || code,costCode:code,costType:'Labor',uom:'hr',allowPrice:false}]; })).values()],
  ];
  for (const rule of lineRules) if (rule.lineKey.startsWith('labor:') && !ruleSources.some(source => source.lineKey === rule.lineKey)) ruleSources.push({lineKey:rule.lineKey,description:rule.description,costCode:rule.lineKey.slice(6),costType:'Labor',uom:'hr',allowPrice:false});
  const ruleItems = ruleSources.map(source => { const rule=rulesByKey.get(source.lineKey); return { ...source,sourceSignature:catalogSourceSignature(source),ignored:rule?.ignored || false,unitCost:source.allowPrice ? rule?.unitCost?.toString() || null : null,reason:rule?.reason || '',revision:rule?.revision || 0 }; });
  return {
    ruleItems,
    ignoredLineKeys: [...ignored].sort(),
    schemaVersion: 3, scope: 'productivity_and_timecards', pricingSource: 'cost_catalog', catalogCheckedAt: catalog?.fetchedAt || null, generatedAt: new Date().toISOString(),
    companyId, projectId, projectName: project.projectName, projectNumber: project.projectNumber, month,
    vendorName: DIRECT_COST_VENDOR, food: { saved: foodTotal, logCount: foodLogCount, entries: foodEntries.map(entry => ({ id: entry.id, spentOn: entry.spentOn, note: entry.note, amount: entry.amount.toFixed(2), createdBy: entry.createdBy, createdAt: entry.createdAt.toISOString() })) },
    ...summary,
    excluded: { ...summary.excluded, productionTracking: logs.length - billLogs.length },
    catalogMappingItems: pricedItems.filter(item => !('fixedPrice' in item) && item.procoreId && visibleItems.has(item.procoreId)).map(item => ({ lineItemId: item.procoreId!, description: item.description || 'Unnamed item', costCode: item.costCode, uom: item.uom, issue: item.pricingIssue, projectPrice: !!item.projectPrice, poPrice: !!item.poPrice, catalogName: item.catalogPrice?.name || null, manual: !!mappingByLine.get(item.procoreId!)?.catalogItemId })),
    lines: [...summary.lines.map(l => ({ ...l, lineKey: l.procoreLineItemId, sourceType: 'productivity' as const })), ...labor.lines, ...(foodLine ? [foodLine] : [])],
    issues, labor: { ...labor, proposalId: laborRates.proposalId,
      combinedHours: new Prisma.Decimal(labor.totalHours).plus(summary.laborHours).toString(),
      combinedPricedHours: new Prisma.Decimal(labor.pricedHours).plus(summary.pricedLaborHours).toString(),
      combinedUnpricedHours: new Prisma.Decimal(labor.unpricedHours).plus(new Prisma.Decimal(summary.laborHours).minus(summary.pricedLaborHours)).toString(),
    }, materialTotal: new Prisma.Decimal(summary.total).plus(foodLine?.amount || '0').toFixed(2),
    total: new Prisma.Decimal(summary.total).plus(labor.total).plus(foodLine?.amount || '0').toFixed(2),
    timecardsNotIncluded: { count: labor.rows.filter(r => r.unitCost === null).reduce((n, r) => n + r.sourceLogs.length, 0), hours: Number(labor.unpricedHours) },
    sourceLogCount: logs.length,
    latestSourceUpdate: logs.length ? new Date(Math.max(...logs.map(l => l.updatedAt.getTime()))).toISOString() : null,
    notes: ['Uses approved productivity logs and non-deleted timecards, including timecards whose source has no approval status.', 'Food uses the entered monthly total once. Project Management labor hours use the fixed $55 hourly rate. Automatic PO pricing uses the positive PO unit price when the catalog contains the cost code and the item is unmatched or its single same-code match has no price. Ambiguous matches need review.', 'Negative category offsets are not included.'],
  };
}

