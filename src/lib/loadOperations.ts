import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { loadProjectUsageData } from './loadProjectUsageReport';
import { loadQboCostCatalog } from './loadQboCostCatalog';
import { loadEstimatingDashboardProjects } from './estimatingDashboard';
import { financialContractBases } from './financialContractBases';
import { ACTIVE_PRODUCTIVITY_PO_SQL } from './procorePurchaseOrderSnapshot';
import { operationsJobDays, operationsRecords, operationsSoldValue, type OperationsPlan } from './operations';
import { operationsPricing } from './operationsPricing';
import type { OperationsReport } from './operationsSummary';

// Mirror the latest-source and holder-aware aliases used by loadProjectUsageData.
// Filter by work date only after version selection, even for opening quantities.
function loadPlans(companyId: string, ids: string[], from: string) {
  return prisma.$queryRaw<OperationsPlan[]>`
    WITH latest AS (
      SELECT DISTINCT ON (p."procoreProjectId", COALESCE(p."procoreId", 'local:' || p.id))
        p."procoreProjectId", p."procoreCompanyId", p."lineItemId", p."lineItemHolderId", p."lineItemHolderType",
        p."lineItemHolderTitle", p."quantityUsed", p."procoreDeletedAt", p.date, p.status
      FROM "ProductivityLog" p WHERE p."procoreCompanyId" = ${companyId} AND p."procoreProjectId" IN (${Prisma.join(ids)})
      ORDER BY p."procoreProjectId", COALESCE(p."procoreId", 'local:' || p.id),
        COALESCE(p."procoreUpdatedAt", p."updatedAt") DESC, p."updatedAt" DESC, p.id DESC
    ), opening AS (
      SELECT p."procoreProjectId" AS project_id, COALESCE(a.target_holder_id, p."lineItemHolderId") AS contract_id,
        COALESCE(a.target_line_item_id, p."lineItemId") AS line_item_id, SUM(p."quantityUsed") AS used
      FROM latest p LEFT JOIN analytics_po_line_aliases a ON a.company_id = p."procoreCompanyId"
        AND a.procore_project_id = p."procoreProjectId" AND a.source_line_item_id = p."lineItemId"
        AND (a.source_holder_id IS NULL OR a.source_holder_id = p."lineItemHolderId")
      WHERE p."procoreDeletedAt" IS NULL AND LOWER(BTRIM(p.status)) = 'approved'
        AND p.date < ${from}::date AND p."quantityUsed" > 0 AND p."lineItemHolderType" = 'PurchaseOrderContract'
        AND COALESCE(p."lineItemHolderTitle", '') NOT ILIKE '%billing file%'
      GROUP BY 1,2,3
    )
    SELECT DISTINCT v.project_id AS "projectId", v.contract_id AS "holderId", v.line_item_id AS "lineItemId",
      v.description, v.cost_code AS "costCode", v.cost_type AS "costType", v.uom, v.quantity AS "expectedQuantity",
      COALESCE(o.used, 0)::float8 AS "usedQuantity"
    FROM analytics_current_po_lines_v v
    LEFT JOIN opening o USING (project_id, contract_id, line_item_id)
    LEFT JOIN "PurchaseOrderContract" c ON c."procoreCompanyId" = v.company_id AND c."procoreProjectId" = v.project_id
      AND c."procoreId" = v.contract_id
    WHERE v.company_id = ${companyId} AND v.project_id IN (${Prisma.join(ids)})
      AND ${Prisma.raw(ACTIVE_PRODUCTIVITY_PO_SQL)} AND COALESCE(c.title, '') NOT ILIKE '%billing file%'
      AND v.quantity > 0`;
}

async function employeeRates(companyId: string, cardIds: string[]) {
  if (!cardIds.length) return new Map<string, number>();
  // A populated login is authoritative. Older cards have only a display name.
  // Count all candidate employees before checking rates to reject namesakes.
  const rows = await prisma.$queryRaw<{ id: string; rate: string | null }[]>`
    SELECT t.id, MAX(e."customFields"->>'hourlyRate') AS rate
    FROM "TimecardEntry" t JOIN "Employee" e ON
      CASE WHEN NULLIF(BTRIM(t."partyLogin"), '') IS NOT NULL THEN
        LOWER(BTRIM(t."partyLogin")) IN (LOWER(BTRIM(e.email)), LOWER(BTRIM(e."customFields"->>'workEmail')))
      ELSE LOWER(BTRIM(COALESCE(NULLIF(BTRIM(t."partyName"), ''), t.party))) = LOWER(BTRIM(e."firstName" || ' ' || e."lastName")) END
    WHERE t."procoreCompanyId" = ${companyId} AND t.id IN (${Prisma.join(cardIds)})
    GROUP BY t.id HAVING COUNT(*) = 1`;
  return new Map(rows.map(r => [r.id, Number(r.rate)]));
}

export async function loadOperations(companyId: string, from: string, through: string): Promise<OperationsReport> {
  const { projects, records: raw } = await loadProjectUsageData(companyId, from, through);
  const records = operationsRecords(companyId, raw, from, through);
  const ids = [...new Set(records.map(r => r.projectId).filter(Boolean))];
  const report: OperationsReport = { from, through, days: [], loadedAt: new Date().toISOString(), catalogAt: null, latestEntryAt: null };
  if (!records.length) return report;
  if (!ids.length) throw new Error('Missing project identities');
  const lineIds = [...new Set(records.map(r => r.lineItemId).filter(Boolean))];
  const [plans, estimates, contracts, catalog, rates, mappings, details, budgets] = await Promise.all([
    loadPlans(companyId, ids, from),
    loadEstimatingDashboardProjects(),
    prisma.procore_prime_contracts_live.findMany({ where: { company_id: companyId, OR: [
      { project_procore_id: { in: ids } }, { project_id: { in: ids } },
    ] }, select: { company_id: true, prime_contract_id: true, project_id: true, project_procore_id: true, status: true, payload: true } }),
    loadQboCostCatalog(companyId),
    employeeRates(companyId, records.filter(r => r.source === 'Timecard').map(r => r.id)),
    prisma.qboCostCatalogMapping.findMany({ where: { companyId, projectId: { in: ids }, lineItemId: { in: lineIds } },
      select: { projectId: true, lineItemId: true, catalogItemId: true, revision: true, sourceSignature: true } }),
    lineIds.length ? prisma.$queryRaw<{
      projectId: string; holderId: string; lineItemId: string; unitCost: number; wbsCode: string; catalogItemId: string;
    }[]>`SELECT DISTINCT "procoreProjectId" AS "projectId", "procorePurchaseOrderContractId" AS "holderId",
      "procoreId" AS "lineItemId", "unitCost", "wbsCode",
      COALESCE("customFields"->'cost_item'->>'id', "customFields"->>'cost_item_id') AS "catalogItemId"
      FROM "PurchaseOrderLineItemContractDetail" WHERE "procoreCompanyId" = ${companyId}
      AND "procoreProjectId" IN (${Prisma.join(ids)}) AND "procoreId" IN (${Prisma.join(lineIds)})` : [],
    prisma.$queryRaw<{ projectId: string; code: string; unit: string; rate: number }[]>`
      SELECT project_id AS "projectId", cost_code AS code, uom AS unit, unit_cost AS rate FROM budgetlineitems_active
      WHERE company_id = ${companyId} AND project_id IN (${Prisma.join(ids)}) AND uom IS NOT NULL`,
  ]);
  const price = operationsPricing({ records, catalog: catalog?.items || [], employeeRates: rates, details, mappings, budgets });
  const bases = financialContractBases(contracts, companyId);
  const days = [...new Set(records.map(r => r.projectId))].flatMap(projectId => {
    const project = projects.find(p => p.procoreProjectId === projectId);
    const sale = operationsSoldValue(projectId, estimates, bases);
    return operationsJobDays({
      ...sale, projectId, projectName: project?.projectName || 'Unlinked project', projectNumber: project?.projectNumber || '',
    }, plans, records, price);
  });
  return {
    ...report, days, catalogAt: catalog?.fetchedAt || null, loadedAt: new Date().toISOString(),
    latestEntryAt: records.map(r => new Date(r.updatedAt).toISOString()).sort().at(-1) || null,
  };
}
