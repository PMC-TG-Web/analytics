import { cookies, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { canAccessCrewScorecard } from '@/lib/crewScorecardAccess';
import { getDeveloperEmail } from '@/lib/developerIdentity';
import { getCurrentUserEmail } from '@/lib/requestUser';
import { hasDatabasePageAccess } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { crewToday, crewWeekStart } from '@/lib/crewScorecard';
import CrewScorecardView from './CrewScorecardView';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Crew Scorecard' };

export default async function CrewScorecardPage() {
  const hostname = ((await headers()).get('host') || '').replace(/:\d+$/, '');
  const localRequest = { nextUrl: { hostname }, cookies: await cookies() };
  const email = getDeveloperEmail(localRequest) || await getCurrentUserEmail();
  if (!email || !canAccessCrewScorecard(email) || !await hasDatabasePageAccess(prisma, email, 'page:/crew-scorecard')) notFound();
  return <CrewScorecardView initialWeek={crewWeekStart(crewToday())} />;
}
