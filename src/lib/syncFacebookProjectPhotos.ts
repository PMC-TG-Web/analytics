import { prisma } from '@/lib/prisma';
import { getClientCredentialsToken, makeRequest, withProcoreLiveApiBypassForSyncSecret } from '@/lib/procore';
import { acquireProcoreWorker, releaseProcoreWorker } from '@/lib/procoreSyncQueue';
import { coordinatedProcoreFetch } from '@/lib/procoreRequestGate';
import { createHash } from 'node:crypto';
import { copyProjectImage, photoBatchSize, projectImageSource, type ProjectPhotoBatch } from './procorePlannerPhotos';
import type { PhotoInventoryPage } from './plannerProjectReview';

type Source = NonNullable<ReturnType<typeof projectImageSource>>;
type Listing = { sources: Source[]; count: number; fingerprint: string };
const inventoryPageSize = 100;
// Download links live briefly in server memory. Cold instances re-read the scoped Procore page.
const recentListings = new Map<string, { listing: Listing; expires: number }>();

async function withPhotoSync<T>(companyId: string, run: (token: string) => Promise<T>) {
  const secret = process.env.PROCORE_SYNC_SECRET?.trim() || process.env.CRON_SECRET?.trim();
  if (!secret) throw new Error('The server photo sync connection is unavailable.');
  const internal = new Request('http://internal/facebook-project-photos', { headers: { 'x-sync-secret': secret } });
  return withProcoreLiveApiBypassForSyncSecret(internal, async () => {
    const lease = await acquireProcoreWorker(companyId);
    if (!lease.acquired) throw Object.assign(new Error('Sync capacity is busy.'), { status: 429 });
    try { return await run(await getClientCredentialsToken()); }
    finally { await releaseProcoreWorker(companyId, lease.leaseId); }
  });
}

async function listImages(companyId: string, projectId: string, page: number, size: number, token: string, reuse = false): Promise<Listing> {
  const key = [companyId, projectId, size, page].join('/');
  const cached = recentListings.get(key);
  if (reuse && cached && cached.expires > Date.now()) return cached.listing;
  const query = new URLSearchParams({ project_id: projectId, page: String(page), per_page: String(size),
    sort: '-created_at', 'filters[private]': 'false' });
  const result = await makeRequest('/rest/v1.0/images?' + query, token, {}, companyId, [400, 401, 403, 404, 422]);
  const rows = Array.isArray(result) ? result : (result as { data?: unknown })?.data;
  if (!Array.isArray(rows)) throw new Error('Unreadable photo listing.');
  const sources: Source[] = [];
  for (const row of rows) {
    const source = row && typeof row === 'object' ? projectImageSource(row, companyId, projectId) : null;
    if (source) sources.push(source);
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(rows.map(row => row?.id))).digest('hex');
  const listing = { sources, count: rows.length, fingerprint };
  if (size === inventoryPageSize) {
    for (const [k, v] of recentListings) if (v.expires <= Date.now()) recentListings.delete(k);
    if (recentListings.size >= 16) recentListings.delete(recentListings.keys().next().value!);
    recentListings.set(key, { listing, expires: Date.now() + 120_000 });
  }
  return listing;
}

async function storedIds(companyId: string, projectId: string, sources: Source[]) {
  const rows = await prisma.facebookPhoto.findMany({ where: { companyId, projectId, id: { in: sources.map(s => s.id) } }, select: { id: true } });
  return new Set(rows.map(p => p.id));
}

export function listFacebookProjectPhotos(companyId: string, projectId: string, page: number): Promise<PhotoInventoryPage> {
  return withPhotoSync(companyId, async token => {
    const { sources, count, fingerprint } = await listImages(companyId, projectId, page, inventoryPageSize, token);
    const known = await storedIds(companyId, projectId, sources);
    return { photos: sources.map(({ id, name, photoDate, sourceId }) => ({ id, name, photoDate, sourceId, stored: known.has(id) })),
      // Continue through an empty terminal page even if the provider clamps per_page.
      hasMore: count > 0, skipped: count - sources.length, fingerprint };
  });
}

export function syncFacebookProjectPhotos(companyId: string, projectId: string, page: number, ids?: string[]): Promise<ProjectPhotoBatch> {
  return withPhotoSync(companyId, async token => {
    const listing = await listImages(companyId, projectId, page, ids ? inventoryPageSize : photoBatchSize, token, !!ids);
    const wanted = ids ? new Set(ids) : null;
    const sources = listing.sources.filter(s => !wanted || wanted.has(s.id));
    const known = await storedIds(companyId, projectId, sources);
    const photos: ProjectPhotoBatch['photos'] = [];
    for (const { urls, ...photo } of sources) {
      if (!known.has(photo.id)) {
        let bytes;
        try {
          bytes = await copyProjectImage(urls, (url, options) => coordinatedProcoreFetch(url, {
            ...options, headers: { Authorization: 'Bearer ' + token, 'Procore-Company-Id': companyId },
          }, companyId, '/fas/project-photo'));
        } catch (error) {
          if ((error as {status?: number})?.status === 429) throw error;
          continue;
        }
        await prisma.facebookPhoto.createMany({ data: { ...photo, companyId, projectId, ...bytes }, skipDuplicates: true });
      }
      photos.push({ id: photo.id, name: photo.name, photoDate: photo.photoDate });
    }
    return { photos, hasMore: !ids && listing.count >= photoBatchSize, skipped: (wanted?.size ?? listing.count) - photos.length };
  });
}
