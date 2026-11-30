import type { Config } from '@netlify/functions';
import { dueForemanWorkDate } from '../../src/lib/foremanDailyReport.ts';

export default async function handler() {
  if (!dueForemanWorkDate(new Date())) return new Response('Outside Eastern delivery time');
  const origin = process.env.APP_BASE_URL;
  const secret = process.env.PROCORE_SYNC_SECRET?.trim();
  if (!secret || !origin) throw new Error('Missing foreman report scheduler configuration.');
  const response = await fetch(new URL('/api/cron/foreman-daily-reports', origin), {
    method: 'POST', headers: { 'x-sync-secret': secret }, redirect: 'error', signal: AbortSignal.timeout(55_000),
  });
  if (!response.ok) throw new Error(`Foreman report worker returned ${response.status}.`);
  return new Response('Processed');
}

// 05:45 New York time in both UTC offsets. Two additional ticks retry pending recipients.
export const config: Config = { schedule: '45,50,55 9,10 * * *' };
