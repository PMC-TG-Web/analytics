import { prisma } from './prisma';
import { canonicalBidBoardId, concreteYardQuantity, selectBoardEstimate } from './estimatingDashboardLogic';
import { loadProjectUsageReport } from './loadProjectUsageReport';
import { PRODUCTIVITY_PM_HOURS_SQL } from './productivityPmHoursSql';

async function closeoutEstimate(companyId: string, projectId: string) {
  const project = await prisma.pmcProject.findUnique({
    where: { companyId_procoreProjectId: { companyId, procoreProjectId: projectId } },
    select: { bidBoardId: true },
  });
  if (!project) return null;
  const linkedId = canonicalBidBoardId(project.bidBoardId);
  const boards = await prisma.pmcBidBoardProject.findMany({
    where: { companyId, ...(linkedId ? { bidBoardId: linkedId } : { procoreProjectId: projectId }) },
    select: { bidBoardId: true, procoreProjectId: true, payload: true },
  });
  const current = boards.filter(b => b.bidBoardId === canonicalBidBoardId(b.bidBoardId)
    && (!b.procoreProjectId || b.procoreProjectId === projectId));
  if (current.length !== 1) return null;
  const board = current[0];
  const where = { companyId, bidBoardProjectId: board.bidBoardId };
  const [proposals, counts] = await Promise.all([
    prisma.procoreEstimateProposal.findMany({ where, select: {
      proposalId: true, procoreProjectId: true, proposalName: true, isBaselineCandidate: true,
      sourceUpdatedAt: true, syncedAt: true, payload: true,
    } }),
    prisma.procoreEstimateLineItem.groupBy({ by: ['proposalId'], where, _count: true }),
  ]);
  const sizes = new Map(counts.map(r => [r.proposalId, r._count]));
  const selected = selectBoardEstimate(proposals.map(p => ({
    ...p, normalizedLineCount: sizes.get(p.proposalId) ?? 0,
  })), board.payload);
  if (!selected?.normalizedLineCount || (selected.procoreProjectId && selected.procoreProjectId !== projectId)) return null;
  const proposalType = (selected.payload as { type?: string } | null)?.type;
  if (proposalType && proposalType.trim().toUpperCase() !== 'ESTIMATE') return null;
  let hours: number | null = null, concrete = 0, count = 0;
  let missingConcrete = false;
  let cursor: bigint | undefined;
  do {
    const lines = await prisma.procoreEstimateLineItem.findMany({
      where: { ...where, proposalId: selected.proposalId, ...(cursor === undefined ? {} : { id: { gt: cursor } }) },
      select: { id: true, procoreProjectId: true, name: true, uom: true, quantity: true, laborHours: true },
      orderBy: { id: 'asc' }, take: 500,
    });
    for (const line of lines) {
      if (line.procoreProjectId && line.procoreProjectId !== projectId) return null;
      if (line.laborHours !== null) hours = (hours ?? 0) + Number(line.laborHours);
      concrete += concreteYardQuantity(line);
      if (line.quantity === null && concreteYardQuantity({ ...line, quantity: 1 }) > 0) missingConcrete = true;
    }
    count += lines.length;
    if (lines.length < 500) break;
    cursor = lines[lines.length - 1].id;
  } while (true);
  return count === selected.normalizedLineCount
    ? { name: selected.proposalName || selected.proposalId, hours, concrete: missingConcrete ? null : concrete }
    : null;
}

export async function loadJobCloseoutUsage(companyId: string, projectId: string) {
  const [estimate, usage, [pm]] = await Promise.all([
    closeoutEstimate(companyId, projectId),
    loadProjectUsageReport(companyId, '', '', projectId),
    prisma.$queryRawUnsafe<{ hours: number | null }[]>(
      `SELECT SUM(actual_hours)::double precision AS hours FROM (${PRODUCTIVITY_PM_HOURS_SQL}) pm`,
      companyId, projectId,
    ),
  ]);
  const project = usage.projects.find(p => p.projectId === projectId);
  return {
    estimate, asOf: usage.loadedAt,
    timecardHours: usage.labor.some(l => l.source === 'Timecard') ? project?.timecardHours ?? null : null,
    pmHours: pm.hours,
    concreteCy: project?.concreteEntries ? project.concreteCy : null,
    reviewLines: project?.reviewLines ?? 0,
  };
}
