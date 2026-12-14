import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { plannerJson, withPlannerAccess } from '@/lib/facebookPlannerApi';
import { prepareFacebookPhoto, uploadLimit } from '@/lib/facebookPhoto';
import { validPhotoId, validProcoreId } from '@/lib/facebookPosts';

const summary = { id: true, name: true } as const;
export function GET(request: NextRequest) {
  return withPlannerAccess(request, async () => {
    const query = request.nextUrl.searchParams;
    const companyId = process.env.PROCORE_COMPANY_ID?.trim();
    const id = query.get('id');
    if (id !== null) {
      if (!validPhotoId(id)) return plannerJson({ error: 'Invalid photo.' }, 400);
      const thumb = query.get('size') === 'thumb';
      const photo = await prisma.facebookPhoto.findUnique({ where: { id, OR: [{ companyId: null }, ...(companyId ? [{ companyId }] : [])] }, select: { image: !thumb, thumbnail: thumb } });
      if (!photo) return plannerJson({ error: 'Photo unavailable.' }, 404);
      return new Response(new Uint8Array(thumb ? photo.thumbnail : photo.image), { headers: {
        'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    }
    const cursor = query.get('after');
    const projectId = query.get('projectId');
    if (projectId && !validProcoreId(projectId)) return plannerJson({ error: 'Invalid project.' }, 400);
    if (projectId && !companyId) return plannerJson({ error: 'Missing Procore company.' }, 503);
    if (cursor !== null && !validPhotoId(cursor)) return plannerJson({ error: 'Invalid photo cursor.' }, 400);
    const rows = await prisma.facebookPhoto.findMany({
      where: { OR: [{ projectId: null, companyId: null }, ...(projectId ? [{ projectId, companyId }] : [])] },
      select: summary, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 25,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    return plannerJson({ photos: rows.slice(0, 24), next: rows.length > 24 ? rows[23].id : null });
  });
}
export function POST(request: NextRequest) {
  return withPlannerAccess(request, async () => {
    if (Number(request.headers.get('content-length')) > uploadLimit) return plannerJson({ error: 'Photo is too large.' }, 413);
    const name = (request.nextUrl.searchParams.get('name') || 'Job photo').trim().slice(0, 100) || 'Job photo';
    const buffer = Buffer.from(await request.arrayBuffer());
    if (buffer.length > uploadLimit) return plannerJson({ error: 'Photo is too large.' }, 413);
    let photo;
    try { photo = await prepareFacebookPhoto(buffer); }
    catch { return plannerJson({ error: 'Choose a readable photo and try again.' }, 400); }
    await prisma.facebookPhoto.createMany({ data: { ...photo, name }, skipDuplicates: true });
    return plannerJson(await prisma.facebookPhoto.findUniqueOrThrow({ where: { id: photo.id }, select: summary }));
  });
}
