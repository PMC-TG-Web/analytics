import { Prisma, type PrismaClient } from '@prisma/client';
import {
  foremanTitles, type DailyAssignment, type DailyCard, type DailyLine, type Foreman, type ForemanDay,
} from './foremanDailyReport.ts';

// A later mirror may delete an entry or move it to another date. Pick the
// latest copy of each candidate source identity before checking the date again.
function entries(table: 'ProductivityLog' | 'TimecardEntry', company: string, date: string) {
  const source = table === 'ProductivityLog' ? Prisma.sql`"ProductivityLog"` : Prisma.sql`"TimecardEntry"`;
  const start = table === 'ProductivityLog' ? Prisma.sql`${date}::date::timestamp`
    : Prisma.sql`(${date}::date::timestamp AT TIME ZONE 'UTC')`;
  return Prisma.sql`WITH candidates AS (
    SELECT DISTINCT "procoreProjectId", coalesce("procoreId", 'local:' || id) AS source_id FROM ${source}
    WHERE "procoreCompanyId"=${company} AND date >= ${start} AND date < ${start} + interval '1 day'
  ), latest AS (
    SELECT DISTINCT ON (c."procoreProjectId",c.source_id) p.* FROM candidates c JOIN ${source} p
      ON p."procoreCompanyId"=${company} AND p."procoreProjectId"=c."procoreProjectId"
      AND coalesce(p."procoreId",'local:' || p.id)=c.source_id
    ORDER BY c."procoreProjectId",c.source_id,coalesce(p."procoreUpdatedAt",p."updatedAt") DESC,p."updatedAt" DESC,p.id DESC
  ), active AS (
    SELECT * FROM latest WHERE date >= ${start} AND date < ${start} + interval '1 day'
      AND "procoreDeletedAt" IS NULL AND lower(trim(coalesce(status,''))) NOT IN ('void','voided','deleted')
  )`;
}

export async function loadForemanDay(db: PrismaClient, company: string, date: string): Promise<ForemanDay> {
  return db.$transaction(async tx => {
    const foremen = await tx.$queryRaw<Foreman[]>`SELECT id,"firstName",lower(trim(email)) AS email FROM "Employee"
      WHERE "isActive" AND lower(trim("jobTitle")) IN (${Prisma.join(foremanTitles)}) ORDER BY id`;
    const lines = await tx.$queryRaw<DailyLine[]>`${entries('ProductivityLog', company, date)}
      SELECT p."procoreProjectId" AS "projectId",p."createdByName" AS creator,p."createdByLogin" AS login,
        coalesce(m.description,nullif(trim(p."lineItemDescription"),''),p."scopeOfWork") AS item,
        p."quantityUsed" AS used,p."quantityDelivered" AS delivered,m.unit,p.notes,p.status
      FROM active p LEFT JOIN analytics_po_line_aliases a ON a.company_id=p."procoreCompanyId"
        AND a.procore_project_id=p."procoreProjectId" AND a.source_line_item_id=p."lineItemId"
        AND (a.source_holder_id IS NULL OR a.source_holder_id=p."lineItemHolderId")
      LEFT JOIN LATERAL (
        SELECT CASE WHEN count(DISTINCT nullif(trim(i.uom),''))=1 THEN max(nullif(trim(i.uom),'')) END AS unit,
          CASE WHEN count(DISTINCT nullif(trim(i.description),''))=1 THEN max(nullif(trim(i.description),'')) END AS description
        FROM "PurchaseOrderLineItemContractDetail" i WHERE p."lineItemHolderType"='PurchaseOrderContract'
          AND i."procoreCompanyId"=p."procoreCompanyId" AND i."procoreProjectId"=p."procoreProjectId"
          AND i."procoreId"=coalesce(a.target_line_item_id,p."lineItemId")
          AND i."procorePurchaseOrderContractId"=CASE WHEN a.id IS NULL THEN p."lineItemHolderId" ELSE a.target_holder_id END
      ) m ON true ORDER BY p."procoreProjectId",p.position NULLS LAST,p."procoreCreatedAt" NULLS LAST,p.id`;
    const cards = await tx.$queryRaw<DailyCard[]>`${entries('TimecardEntry', company, date)}
      SELECT "procoreProjectId" AS "projectId","createdByLogin" AS login,"partyLogin" AS "workerLogin",
        "partyId" AS "workerId","partyName",party,coalesce(hours,"totalHoursWorked") AS hours
      FROM active ORDER BY id`;
    const assignments = await tx.$queryRaw<DailyAssignment[]>`
      SELECT procore_project_id AS "projectId",foreman_id AS "employeeId" FROM pmc_schedule_entries
      WHERE company_id=${company} AND date=${date}::date AND foreman_id IS NOT NULL AND hours>0
      UNION
      SELECT j.procore_project_id,s.foreman FROM "ActiveSchedule" s JOIN "Project" p ON p.id=s."projectId"
      JOIN pmc_projects j ON j.company_id=${company} AND j.procore_project_id=p."procoreId"
      WHERE s.date=${date} AND s.foreman IS NOT NULL AND s.hours>0`;
    const ids = [...new Set([...assignments, ...lines, ...cards].map(row => row.projectId))];
    const projects = await tx.pmcProject.findMany({ where: { companyId: company, procoreProjectId: { in: ids } },
      select: { procoreProjectId: true, projectName: true, projectNumber: true }, orderBy: [{ projectName: 'asc' }, { procoreProjectId: 'asc' }] });
    return { foremen, assignments, lines, cards, projects: projects.map(p => ({
      id: p.procoreProjectId, name: p.projectName, number: p.projectNumber,
    })) };
  }, { isolationLevel: 'RepeatableRead', timeout: 14000 });
}
