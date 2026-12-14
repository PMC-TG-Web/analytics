import type { PrismaClient } from '@prisma/client';
import { shiftDay, type FacebookPost } from './facebookPosts.ts';

export function readPostingWeek(db: PrismaClient, monday: string) {
  const companyId = process.env.PROCORE_COMPANY_ID?.trim();
  return db.facebookPost.findMany({ where: { day: { gte: monday, lt: shiftDay(monday, 7) },
    OR: [{ companyId: null }, ...(companyId ? [{ companyId }] : [])],
  }, orderBy: [{ day: 'asc' }, { topic: 'asc' }, { id: 'asc' }] });
}

export async function saveFacebookPost(db: PrismaClient, input: FacebookPost, companyId = process.env.PROCORE_COMPANY_ID?.trim()) {
  const { id, revision, ...data } = input;
  if (data.projectId && (!companyId || !await db.pmcProject.findUnique({
    where: { companyId_procoreProjectId: { companyId, procoreProjectId: data.projectId } }, select: { procoreProjectId: true },
  }))) throw new PlannerConflict('Choose a project from the current project list.');
  const scoped = data.projectId ? [{ companyId, projectId: data.projectId }] : [];
  const found = await db.facebookPhoto.count({ where: { id: { in: data.photoIds }, OR: [{ companyId: null, projectId: null }, ...scoped] } });
  if (found !== data.photoIds.length) throw new PlannerConflict('A selected photo is unavailable. Review the photos and save again.');
  const fields = { ...data, ...('projectId' in data ? { companyId: data.projectId ? companyId : null } : {}) };
  const saved = revision === 0
    ? await db.facebookPost.createMany({ data: { id, ...fields }, skipDuplicates: true })
    : await db.facebookPost.updateMany({ where: { id, revision, OR: [{ companyId: null }, ...(companyId ? [{ companyId }] : [])] }, data: { ...fields, revision: { increment: 1 } } });
  if (saved.count === 0) {
    const current = await db.facebookPost.findUnique({ where: { id } });
    // A retried request may already have been committed before the response was lost.
    if ((current?.companyId && current.companyId !== companyId) || current?.revision !== revision + 1 || !Object.entries(data).every(([key, value]) =>
      JSON.stringify(current[key as keyof typeof current]) === JSON.stringify(value))) {
      throw new PlannerConflict('Someone saved a newer version. Copy any edits you want to keep, then reopen the saved post.');
    }
  }
  return { ...input, revision: revision + 1 };
}

export class PlannerConflict extends Error {}
