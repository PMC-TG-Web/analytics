import type { NextRequest } from 'next/server';
import { plannerJson, withPlannerAccess } from '@/lib/facebookPlannerApi';
import { validProcoreId } from '@/lib/facebookPosts';
import { syncFacebookProjectPhotos } from '@/lib/syncFacebookProjectPhotos';
import { photoBatchSize } from '@/lib/procorePlannerPhotos';
import { prisma } from '@/lib/prisma';

export const maxDuration = 60;
export function POST(request: NextRequest) {
  return withPlannerAccess(request, async () => {
    const body = await request.json().catch(() => null);
    const projectId = body?.projectId;
    const page = body?.page;
    const companyId = process.env.PROCORE_COMPANY_ID?.trim();
    if (!validProcoreId(projectId) || !Number.isSafeInteger(page) || page < 1 || page > 10000) return plannerJson({ error: 'Choose a project and photo page.' }, 400);
    if (!companyId) return plannerJson({ error: 'Missing Procore company.' }, 503);
    const project = await prisma.pmcProject.findUnique({ where: { companyId_procoreProjectId: { companyId, procoreProjectId: projectId } }, select: { procoreProjectId: true } });
    if (!project) return plannerJson({ error: 'This project is unavailable.' }, 404);
    try { return plannerJson(await syncFacebookProjectPhotos(companyId, projectId, page)); }
    catch (error) {
      const status = Number((error as {status?: number})?.status);
      if (status === 429) {
        if (page === 1) {
          const photos = await prisma.facebookPhoto.findMany({ where: { companyId, projectId }, distinct: ['sourceId'],
            orderBy: [{ photoDate: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'asc' }],
            select: { id: true, name: true, photoDate: true }, take: photoBatchSize });
          if (photos.length) return plannerJson({ photos, hasMore: false, skipped: 0, savedOnly: true });
        }
        return plannerJson({ error: 'Procore sync is busy. Try these project photos again shortly.' }, 429);
      }
      if ([401, 403, 404].includes(status)) return plannerJson({ error: 'The Procore sync connection cannot read Photos on this project. Check its project Photos permission.' }, 502);
      return plannerJson({ error: 'Could not retrieve this project’s photos from Procore. Please retry.' }, 503);
    }
  });
}
