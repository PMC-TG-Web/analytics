import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getRequestUserEmail } from '@/lib/requestUser';
import { validateCsrfRequest } from '@/lib/csrfProtection';
import { canAccessPayroll } from '@/lib/payrollAccess';
import { decryptPayroll, encryptPayroll, MAX_PAYROLL_BYTES, payrollArchiveKey, validPayrollArchive } from '@/lib/payrollArchive';
import { hasDatabasePageAccess } from '@/lib/permissions';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });

async function actorFor(request: NextRequest) {
  const actor = await getRequestUserEmail(request);
  return actor && canAccessPayroll(actor) && await hasDatabasePageAccess(prisma, actor, 'page:/accounting/pay-stubs')
    ? actor : null;
}

async function readBoundedBody(request: NextRequest): Promise<string | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_PAYROLL_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function GET(request: NextRequest) {
  if (!await actorFor(request)) return json({ error: 'Access denied.' }, 403);
  try {
    const key = payrollArchiveKey(process.env.PAYROLL_ENCRYPTION_KEY);
    const rows = await prisma.$queryRaw<{ encrypted_payload: string }[]>`
      SELECT encrypted_payload FROM payroll_archive WHERE id = ${'primary'} LIMIT 1
    `;
    if (!rows.length) return json({ data: null });
    const data: unknown = JSON.parse(decryptPayroll(rows[0].encrypted_payload, key));
    if (!validPayrollArchive(data)) throw new Error('Invalid archive.');
    return json({ data });
  } catch (error) {
    console.error('[payroll-archive] Read failed', { errorType: error instanceof Error ? error.name : 'UnknownError' });
    return json({ error: 'Payroll archive unavailable. Please contact an administrator.' }, 503);
  }
}

export async function POST(request: NextRequest) {
  if (!validateCsrfRequest({ method: request.method, requestUrl: request.url, origin: request.headers.get('origin'), referer: request.headers.get('referer') }).allowed) {
    return json({ error: 'A same-origin request is required.' }, 403);
  }
  const actor = await actorFor(request);
  if (!actor) return json({ error: 'Access denied.' }, 403);
  const raw = await readBoundedBody(request);
  if (!raw) return json({ error: 'Payroll data is empty or exceeds the size limit.' }, 413);
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return json({ error: 'Invalid payroll data.' }, 400); }
  if (!validPayrollArchive(data)) return json({ error: 'Payroll data failed validation.' }, 400);
  try {
    const key = payrollArchiveKey(process.env.PAYROLL_ENCRYPTION_KEY);
    const encrypted = encryptPayroll(JSON.stringify(data), key);
    const inserted = await prisma.$executeRaw`
      INSERT INTO payroll_archive (id, encrypted_payload, created_by)
      VALUES (${'primary'}, ${encrypted}, ${actor})
      ON CONFLICT (id) DO NOTHING
    `;
    if (!inserted) return json({ error: 'A payroll archive already exists; it was not overwritten.' }, 409);
    return json({ saved: true }, 201);
  } catch (error) {
    console.error('[payroll-archive] Save failed', { errorType: error instanceof Error ? error.name : 'UnknownError' });
    return json({ error: 'Payroll archive was not saved. Check the encryption key and database migration.' }, 503);
  }
}
