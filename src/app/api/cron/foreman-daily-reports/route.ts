import { authorizedMarketSync as authorizedSyncSecret } from '@/lib/marketSyncAuth';
import { dueForemanWorkDate } from '@/lib/foremanDailyReport';
import { sendForemanDailyReports } from '@/lib/sendForemanDailyReports';

export const maxDuration = 60;
export async function POST(request: Request) {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
  if (!authorizedSyncSecret(request.headers.get('x-sync-secret'))) return json({ error: 'Unauthorized' }, 401);
  const date = dueForemanWorkDate(new Date());
  if (!date) return json({ skipped: true });
  const company = process.env.PROCORE_COMPANY_ID?.trim();
  if (!company || !/^\d+$/.test(company)) return json({ error: 'Missing reporting company.' }, 503);
  try {
    const result = await sendForemanDailyReports(company, date);
    return json({ date, ...result }, result.failed ? 503 : 200);
  } catch {
    return json({ date, error: 'Foreman daily report processing failed.' }, 503);
  }
}
