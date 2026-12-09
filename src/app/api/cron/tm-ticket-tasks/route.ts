import { hasValidProcoreSyncSecret, withProcoreLiveApiBypassForSyncSecret } from '@/lib/procore';
import { runTmTicketTasks } from '@/lib/tmTicketTaskWorker';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(request: Request) {
  if (!hasValidProcoreSyncSecret(request)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const companyId = process.env.PROCORE_COMPANY_ID?.trim();
  if (!companyId) return Response.json({ error: 'Missing company configuration.' }, { status: 503 });
  try {
    return await withProcoreLiveApiBypassForSyncSecret(request, async () =>
      Response.json(await runTmTicketTasks(companyId), { headers: { 'Cache-Control': 'no-store' } }));
  } catch {
    return Response.json({ error: 'Unable to process T&M ticket tasks.' }, { status: 503 });
  }
}
