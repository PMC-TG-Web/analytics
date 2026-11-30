import { Resend } from 'resend';
import { prisma } from './prisma';
import { buildForemanEmail, foremanReportBcc } from './foremanDailyReport';
import { loadForemanDay } from './loadForemanDailyReport';
import { isPmcdecorEmail } from './timecardNotification';

type Envelope = ReturnType<typeof buildForemanEmail> & { from: string; to: string[]; bcc: string[] };

export async function sendForemanDailyReports(company: string, date: string) {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing mail configuration.');
  const from = (process.env.PRODUCTIVITY_REVIEW_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || 'Field Operations <notifications@pmcdecor.com>').trim();
  const provider = new Resend(apiKey);
  const day = await loadForemanDay(prisma, company, date);
  const receipts = await prisma.$queryRaw<{ id: string }[]>`SELECT employee_id AS id FROM foreman_daily_deliveries
    WHERE company_id=${company} AND work_date=${date}::date AND sent_at IS NOT NULL`;
  const done = new Set(receipts.map(r => r.id));
  const results = { sent: 0, alreadySent: 0, failed: 0 };
  for (const person of day.foremen) {
    if (done.has(person.id)) { results.alreadySent++; continue; }
    try {
      if (!person.email || !isPmcdecorEmail(person.email) || day.foremen.filter(p => p.email === person.email).length !== 1) {
        throw new Error('Foreman needs a unique work email.');
      }
      const message: Envelope = { from, to: [person.email], bcc: [foremanReportBcc], ...buildForemanEmail(company, date, person, day) };
      // The winner freezes the entire provider request. Concurrent workers and a
      // retry after an accepted send use identical content and an identical key.
      const [receipt] = await prisma.$transaction(async tx => {
        await tx.$executeRaw`INSERT INTO foreman_daily_deliveries(company_id,work_date,employee_id,envelope)
          VALUES(${company},${date}::date,${person.id},${JSON.stringify(message)}::jsonb)
          ON CONFLICT (company_id,work_date,employee_id) DO NOTHING`;
        return tx.$queryRaw<{ envelope: Envelope | null; sent_at: Date | null }[]>`SELECT envelope,sent_at FROM foreman_daily_deliveries
          WHERE company_id=${company} AND work_date=${date}::date AND employee_id=${person.id}`;
      });
      if (receipt?.sent_at) { results.alreadySent++; continue; }
      const frozen = receipt?.envelope;
      if (!frozen || frozen.to.length !== 1 || frozen.to[0] !== person.email ||
          frozen.bcc.length !== 1 || frozen.bcc[0] !== foremanReportBcc) throw new Error('Recipient changed.');
      const key = `foreman-daily-v1-${company}-${date}-${person.id}`;
      const response = await provider.emails.send(frozen, { idempotencyKey: key });
      if (response.error || !response.data?.id) throw new Error('Mail provider did not confirm the send.');
      await prisma.$executeRaw`UPDATE foreman_daily_deliveries SET sent_at=now(),provider_message_id=${response.data.id},envelope=NULL
        WHERE company_id=${company} AND work_date=${date}::date AND employee_id=${person.id} AND sent_at IS NULL`;
      results.sent++;
    } catch (error) {
      console.error('[foreman-daily-report] Recipient delivery failed', { date, employeeId: person.id, errorType: error instanceof Error ? error.name : 'Unknown' });
      results.failed++;
    }
    // The shared mail account has a request-per-second limit.
    await new Promise(resolve => setTimeout(resolve, 650));
  }
  return results;
}
