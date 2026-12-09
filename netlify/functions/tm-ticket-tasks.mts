import type { Config } from '@netlify/functions';

export default async function handler() {
  const origin = process.env.APP_BASE_URL;
  const secret = process.env.PROCORE_SYNC_SECRET?.trim();
  if (!origin || !secret) throw new Error('Missing T&M ticket scheduler configuration.');
  const response = await fetch(new URL('/api/cron/tm-ticket-tasks', origin), {
    method: 'POST', headers: { 'x-sync-secret': secret }, redirect: 'error', signal: AbortSignal.timeout(55_000),
  });
  if (!response.ok) throw new Error(`T&M ticket worker returned ${response.status}.`);
  const result = await response.json();
  console.log(JSON.stringify({ event: 'tm-ticket-tasks', ...result }));
  return new Response('Processed');
}

export const config: Config = { schedule: '1-59/2 * * * *' };
