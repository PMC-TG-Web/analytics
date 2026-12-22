import { NextRequest, NextResponse } from 'next/server';
import { getRequestUserEmail } from '@/lib/requestUser';
import { hasDatabasePageAccess } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { operationsPeriod } from '@/lib/operations';
import { loadOperations } from '@/lib/loadOperations';

export const dynamic = 'force-dynamic';
const json = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function GET(request: NextRequest) {
  try {
    const email = await getRequestUserEmail(request);
    if (!email) return json({ error: 'Sign in to view Operations.' }, 401);
    if (!await hasDatabasePageAccess(prisma, email, 'page:/operations')) return json({ error: 'Operations permission is required.' }, 403);
    const params = request.nextUrl.searchParams;
    const from = params.get('from') || '', through = params.get('through') || '';
    try { operationsPeriod(from, through); } catch (error) {
      return json({ error: error instanceof Error ? error.message : 'Invalid dates.' }, 400);
    }
    const companyId = process.env.PROCORE_COMPANY_ID?.trim();
    if (!companyId) return json({ error: 'Procore company is not configured.' }, 503);
    return json(await loadOperations(companyId, from, through));
  } catch (error) {
    console.error('[operations] Read failed', { type: error instanceof Error ? error.name : 'UnknownError' });
    return json({ error: 'Could not load the saved project data. Try refreshing.' }, 503);
  }
}
