import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getRequestUserEmail } from '@/lib/requestUser';
import { hasDatabasePageAccess } from '@/lib/permissions';
import { validateCsrfRequest } from '@/lib/csrfProtection';
import { canQueueBanquetAction, parseBanquetAction, parseBanquetYear, VOTING_ACTIONS, type BanquetChange } from '@/lib/banquetBucks';
import { applyBanquetAction, BanquetActionError, loadBanquetState } from '@/lib/banquetBucksStore';

export const dynamic = 'force-dynamic';
const AUCTION_PAGE = 'page:/banquet-bucks';
const AUCTION_ENTRY_PAGE = 'page:/banquet-bucks/auction';
const VOTING_PAGE = 'page:/banquet-bucks/voting';
const MAX_BODY = 200_000;
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

async function accessFor(actor: string) {
  const auction = await hasDatabasePageAccess(prisma, actor, AUCTION_PAGE)
    || await hasDatabasePageAccess(prisma, actor, AUCTION_ENTRY_PAGE);
  return { auction, voting: auction || await hasDatabasePageAccess(prisma, actor, VOTING_PAGE) };
}

export async function GET(request: NextRequest) {
  try {
    const actor = await getRequestUserEmail(request);
    if (!actor) return json({ error: 'Sign in to view Banquet Bucks.' }, 401);
    const access = await accessFor(actor);
    if (!access.voting) return json({ error: 'Banquet Bucks access is required.' }, 403);
    const year = parseBanquetYear(request.nextUrl.searchParams.get('year'));
    if (year === null) return json({ error: 'Choose a valid banquet year.' }, 400);
    const response = json(await loadBanquetState(prisma, year));
    response.headers.set('X-Banquet-Account', encodeURIComponent(actor));
    response.headers.set('X-Banquet-Access', access.auction ? 'auction' : 'voting');
    return response;
  } catch {
    return json({ error: 'Unable to load Banquet Bucks. Retry in a moment.' }, 503);
  }
}

export async function POST(request: NextRequest) {
  if (!validateCsrfRequest({ method: request.method, requestUrl: request.url, origin: request.headers.get('origin'), referer: request.headers.get('referer') }).allowed) return json({ error: 'A same-origin request is required.' }, 403);
  try {
    const actor = await getRequestUserEmail(request);
    if (!actor) return json({ error: 'Sign in to update Banquet Bucks.' }, 401);
    const access = await accessFor(actor);
    if (!access.voting) return json({ error: 'Banquet Bucks access is required.' }, 403);
    const raw = await request.text();
    if (raw.length > MAX_BODY) return json({ error: 'Request is too large.' }, 413);
    let body: { year?: unknown; action?: unknown; change?: BanquetChange };
    try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid request.' }, 400); }
    const year = parseBanquetYear(body?.year);
    const action = parseBanquetAction(body?.action);
    if (year === null || !action) return json({ error: 'Invalid request.' }, 400);
    if (!access.auction && !VOTING_ACTIONS.includes(action.type)) return json({ error: 'Banquet Bucks auction access is required.' }, 403);
    const change = body.change;
    if (change !== undefined) {
      if (!change || !canQueueBanquetAction(action) || typeof change.id !== 'string'
        || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(change.id)
        || (change.expectedUpdatedAt !== undefined && (typeof change.expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(change.expectedUpdatedAt))))) {
        return json({ error: 'Invalid banquet change.' }, 400);
      }
      if (change.account !== encodeURIComponent(actor)) return json({ error: 'Sign in with the original banquet account to sync.' }, 403);
    }
    return json(await applyBanquetAction(prisma, year, action, actor, change));
  } catch (error) {
    if (error instanceof BanquetActionError) return json({ error: error.message }, error.status);
    console.error('Banquet Bucks save failed:', error);
    return json({ error: 'Unable to save the change. Refresh and try again.' }, 503);
  }
}
