import { prisma } from '@/lib/prisma';
import { getClientCredentialsToken, makeRequest, withProcoreLiveApiBypassForSyncSecret } from '@/lib/procore';
import { acquireProcoreWorker, releaseProcoreWorker } from '@/lib/procoreSyncQueue';
import { coordinatedProcoreFetch } from '@/lib/procoreRequestGate';
import { copyProjectImage, photoBatchSize, projectImageSource, type ProjectPhotoBatch } from './procorePlannerPhotos';

export async function syncFacebookProjectPhotos(companyId: string, projectId: string, page: number): Promise<ProjectPhotoBatch> {
  const secret = process.env.PROCORE_SYNC_SECRET?.trim() || process.env.CRON_SECRET?.trim();
  if (!secret) throw new Error('The server photo sync connection is unavailable.');
  const internal = new Request('http://internal/facebook-project-photos', { headers: { 'x-sync-secret': secret } });
  return withProcoreLiveApiBypassForSyncSecret(internal, async () => {
    const lease = await acquireProcoreWorker(companyId);
    if (!lease.acquired) throw Object.assign(new Error('Sync capacity is busy.'), { status: 429 });
    try {
      const token = await getClientCredentialsToken();
      const query = new URLSearchParams({ project_id: projectId, page: String(page), per_page: String(photoBatchSize),
        sort: '-created_at', 'filters[private]': 'false' });
      const result = await makeRequest('/rest/v1.0/images?' + query, token, {}, companyId, [400, 401, 403, 404, 422]);
      const rows = Array.isArray(result) ? result : (result as {data?: unknown})?.data;
      if (!Array.isArray(rows)) throw new Error('Unreadable photo listing.');
      const sources = rows.slice(0, photoBatchSize).filter(r => r && typeof r === 'object').map(r => projectImageSource(r, companyId, projectId)).filter(Boolean);
      const known = new Set((await prisma.facebookPhoto.findMany({
        where: { companyId, projectId, id: { in: sources.map(s => s.id) } }, select: { id: true },
      })).map(p => p.id));
      const photos: ProjectPhotoBatch['photos'] = [];
      for (let i = 0; i < sources.length; i += 2) {
        const pair = await Promise.all(sources.slice(i, i + 2).map(async source => {
          const { urls, ...photo } = source;
          if (!known.has(photo.id)) {
            let bytes;
            try {
              bytes = await copyProjectImage(urls, (url, options) => coordinatedProcoreFetch(url, {
                ...options, headers: { Authorization: 'Bearer ' + token, 'Procore-Company-Id': companyId },
              }, companyId, '/fas/project-photo'));
            } catch (error) {
              if ((error as {status?: number})?.status === 429) throw error;
              return null;
            }
            await prisma.facebookPhoto.createMany({ data: { ...photo, companyId, projectId, ...bytes }, skipDuplicates: true });
          }
          return { id: photo.id, name: photo.name, photoDate: photo.photoDate };
        }));
        photos.push(...pair.filter(Boolean));
      }
      return { photos, hasMore: rows.length >= photoBatchSize, skipped: rows.length - photos.length };
    } finally { await releaseProcoreWorker(companyId, lease.leaseId); }
  });
}
