import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getRequestUserEmail } from '@/lib/requestUser';
import { hasDatabasePageAccess } from '@/lib/permissions';
import { validateCsrfRequest } from '@/lib/csrfProtection';

export function plannerJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
export async function withPlannerAccess(request: NextRequest, action: () => Promise<Response>) {
  try {
    const origin = request.headers.get('origin');
    const referer = request.headers.get('referer');
    if (!validateCsrfRequest({ method: request.method, requestUrl: request.url, origin, referer }).allowed)
      return plannerJson({ error: 'Open the planner to make changes.' }, 403);
    const email = await getRequestUserEmail(request);
    if (!email) return plannerJson({ error: 'Sign in to use the planner.' }, 401);
    if (!await hasDatabasePageAccess(prisma, email, 'page:/facebook-posts'))
      return plannerJson({ error: 'Facebook posts access is required.' }, 403);
    return await action();
  } catch {
    return plannerJson({ error: 'The posting workspace is unavailable. Please retry.' }, 503);
  }
}
