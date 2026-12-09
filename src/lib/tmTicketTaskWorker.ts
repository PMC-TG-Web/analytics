import { prisma } from '@/lib/prisma';
import { getClientCredentialsToken, makeRequest } from '@/lib/procore';
import { acquireProcoreWorker, claimDueProject, deferProjectSync, finishProjectSync, releaseProcoreWorker, seedPmcProjectSyncQueue, type QueuedProject } from '@/lib/procoreSyncQueue';
import { resolveProjectManagerAssigneeIds } from '@/lib/procoreProductivityReviewTask';
import { ensureTicketPricingTask, signedTicketPage } from './tmTicketTasks';

const DATASET = 'tm_ticket_pricing';
type PageProgress = { nextPage?: number; awaitingSignature?: boolean; missingSignatureDate?: number };

function rateLimitUntil(error: unknown) {
  const provider = error as { status?: number; rateLimitUntil?: Date };
  return provider?.status === 429 ? provider.rateLimitUntil ?? new Date(Date.now() + 15 * 60_000) : null;
}

async function scanProject(project: QueuedProject, token: string, activatedAt: Date, holidays: Set<string>) {
  const saved = project.lastResult as PageProgress | null;
  const page = saved?.nextPage || 1;
  try {
    const payload = await makeRequest(
      `/rest/v1.0/projects/${encodeURIComponent(project.projectId)}/time_and_material_entries?page=${page}&per_page=100`,
      token, { cache: 'no-store' }, project.companyId, [403, 404],
    );
    const { tickets, count, awaitingSignature, missingSignatureDate } = signedTicketPage(payload,
      { companyId: project.companyId, projectId: project.projectId }, activatedAt, holidays);
    // A repeated page, re-signature or late status change cannot reset the first observation or sent receipt.
    if (tickets.length) await prisma.tmTicketTask.createMany({ data: tickets, skipDuplicates: true });
    const watching = awaitingSignature || (page > 1 && Boolean(saved?.awaitingSignature));
    const gaps = missingSignatureDate + (page > 1 ? saved?.missingSignatureDate || 0 : 0);
    const nextPage = count === 100 ? page + 1 : null;
    await finishProjectSync({ project, success: true, nextRunMinutes: nextPage ? 0 : watching ? 15 : 90,
      result: { nextPage, awaitingSignature: watching, missingSignatureDate: gaps, page, count } });
    return { read: count, failed: false };
  } catch (error) {
    const until = rateLimitUntil(error);
    if (until) {
      await deferProjectSync({ project, until, result: project.lastResult });
      throw error;
    }
    const status = Number((error as { status?: number })?.status || 0);
    await finishProjectSync({ project, success: false, nextRunMinutes: [403, 404].includes(status) ? 360 : 10,
      error: status ? `T&M ticket read returned ${status}.` : 'T&M ticket scan failed.', result: project.lastResult });
    return { read: 0, failed: true };
  }
}

async function deliverNextTask(companyId: string, token: string) {
  const now = new Date();
  const ticket = await prisma.tmTicketTask.findFirst({ where: { companyId, status: 'pending', retryAt: { lte: now } },
    orderBy: [{ retryAt: 'asc' }, { verifiedAt: 'asc' }] });
  if (!ticket) return 'empty';
  const key = { companyId, projectId: ticket.projectId, ticketId: ticket.ticketId, status: 'pending' };
  // Outlast the worker invocation. If the provider accepted a POST before a timeout, the next claim finds its tag.
  const lease = new Date(now.getTime() + 5 * 60_000);
  const claimed = await prisma.tmTicketTask.updateMany({ where: { ...key, retryAt: ticket.retryAt }, data: { retryAt: lease } });
  if (!claimed.count) return 'busy';
  const claimedKey = { ...key, retryAt: lease };
  try {
    const taskId = await ensureTicketPricingTask(ticket,
      (path, options) => makeRequest(path, token, options, companyId),
      () => resolveProjectManagerAssigneeIds({ companyId, projectId: ticket.projectId, token, requireActiveDirectoryUser: true }));
    await prisma.tmTicketTask.updateMany({ where: claimedKey, data: { status: 'sent', taskId, lastError: null } });
    return 'sent';
  } catch (error) {
    const until = rateLimitUntil(error);
    const missingPM = error instanceof Error && error.message === 'No active PMC project manager.';
    await prisma.tmTicketTask.updateMany({ where: claimedKey, data: {
      retryAt: until || new Date(Date.now() + (missingPM ? 30 : 10) * 60_000),
      lastError: missingPM ? 'No active PMC project manager.' : 'Pricing task delivery needs a retry.',
    } });
    if (until) throw error;
    return 'retry';
  }
}

export async function runTmTicketTasks(companyId: string) {
  await seedPmcProjectSyncQueue(companyId, DATASET);
  // Queue rows are retained when a project leaves scope. Their earliest creation is the company's
  // original activation, including for projects first discovered on a later tick.
  const activation = await prisma.procoreSyncProjectState.aggregate({ where: { companyId, dataset: DATASET }, _min: { createdAt: true } });
  const activatedAt = activation._min.createdAt;
  if (!activatedAt) return { skipped: 'no_projects' };
  const worker = await acquireProcoreWorker(companyId, 3);
  if (!worker.acquired) return { skipped: worker.reason };
  const deadline = Date.now() + 17_000;
  let pages = 0, read = 0, sent = 0, retries = 0;
  try {
    const token = await getClientCredentialsToken();
    // Deliver known signatures first so a slow or rate-limited scan cannot starve them.
    for (let n = 0; n < 3 && Date.now() < deadline; n++) {
      const result = await deliverNextTask(companyId, token);
      if (result === 'empty' || result === 'busy') break;
      if (result === 'sent') sent++;
      else retries++;
    }
    const holidays = new Set((await prisma.holiday.findMany({ where: { isPaid: true }, select: { date: true } })).map(row => row.date));
    for (let n = 0; n < 5 && Date.now() < deadline; n++) {
      const project = await claimDueProject({ companyId, dataset: DATASET, leaseId: worker.leaseId, leaseMinutes: 3, retryAfterInterruptedClaim: true });
      if (!project) break;
      const result = await scanProject(project, token, activatedAt, holidays);
      read += result.read;
      pages++;
      if (result.failed) retries++;
    }
    return { activatedAt, pages, read, sent, retries };
  } catch (error) {
    if (!rateLimitUntil(error)) throw error;
    return { activatedAt, pages, read, sent, retries, skipped: 'rate_limit_cooldown' };
  } finally {
    await releaseProcoreWorker(companyId, worker.leaseId);
  }
}
