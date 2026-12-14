import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { plannerJson, withPlannerAccess } from '@/lib/facebookPlannerApi';
import { parsePost, validDay, weekStart } from '@/lib/facebookPosts';
import { PlannerConflict, readPostingWeek, saveFacebookPost } from '@/lib/facebookPostStore';

export function GET(request: NextRequest) {
  return withPlannerAccess(request, async () => {
    const day = request.nextUrl.searchParams.get('week');
    if (!validDay(day)) return plannerJson({ error: 'Choose a valid week.' }, 400);
    return plannerJson({ posts: await readPostingWeek(prisma, weekStart(day)) });
  });
}
export function POST(request: NextRequest) {
  return withPlannerAccess(request, async () => {
    const raw = await request.text();
    if (raw.length > 44000) return plannerJson({ error: 'Post is too long.' }, 413);
    let input;
    try { input = parsePost(JSON.parse(raw)); } catch { /* Invalid JSON */ }
    if (!input) return plannerJson({ error: 'Check the topic and date. Ready and posted items also need a caption.' }, 400);
    try { return plannerJson(await saveFacebookPost(prisma, input)); }
    catch (error) {
      if (error instanceof PlannerConflict) return plannerJson({ error: error.message }, 409);
      throw error;
    }
  });
}
