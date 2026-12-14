import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { validProcoreId, type PhotoInfo } from './facebookPosts.ts';

export { projectPhotoTransferSize as photoBatchSize } from './plannerProjectReview.ts';
export type ProjectPhoto = PhotoInfo & { photoDate: string | null };
export type ProjectPhotoBatch = { photos: ProjectPhoto[]; hasMore: boolean; skipped: number; savedOnly?: boolean };

export function projectImageSource(row: Record<string, unknown>, companyId: string, projectId: string) {
  const sourceId = String(row.id ?? '');
  if (!validProcoreId(sourceId) || row.private !== false || row.permanently_deleted === true ||
    row.image_category_private === true || (row.project_id != null && String(row.project_id) !== projectId)) return null;
  const urls = [row.url, row.thumbnail_url].filter((url): url is string => typeof url === 'string' && !!url);
  if (!urls.length) return null;
  const date = String(row.taken_at || row.created_at || '').slice(0, 10);
  const revision = String(row.updated_at || row.created_at || '');
  return { id: createHash('sha256').update(JSON.stringify(['procore', companyId, projectId, sourceId, revision])).digest('hex'),
    sourceId, photoDate: /^\d{4}-\d\d-\d\d$/.test(date) ? date : null,
    name: String(row.description || row.filename || 'Project photo').trim().slice(0, 100), urls };
}

const maxBytes = 16_000_000;
function isProcoreMedia(url: URL) {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    ['procore.com', 'procoretech.com', 'amazonaws.com', 'cloudfront.net'].some(host => url.hostname === host || url.hostname.endsWith('.' + host));
}
// Media links come only from the server's project listing. Signed storage redirects never receive a bearer token.
type FetchFile = (url: string, options: RequestInit) => Promise<Response>;
async function readMedia(source: string, fetchProcoreFile: FetchFile) {
  let url = new URL(source);
  const signal = AbortSignal.timeout(6500);
  for (let hop = 0; hop < 5 && isProcoreMedia(url); hop++) {
    const options: RequestInit = { redirect: 'manual', cache: 'no-store', signal };
    const authenticated = hop === 0 && /^(?:us\d+|eu\d+|au\d+|ca\d+|api|app)\.procore\.com$/.test(url.hostname) && url.pathname.startsWith('/fas/');
    const response = authenticated ? await fetchProcoreFile(url.href, options) : await fetch(url, options);
    if (response.status === 429) {
      await response.body?.cancel();
      throw Object.assign(new Error('Procore is busy.'), { status: 429, retryAfter: Number(response.headers.get('retry-after')) || undefined });
    }
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      url = new URL(response.headers.get('location')!, url);
      await response.body?.cancel(); continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel(); break;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) return Buffer.concat(chunks);
      size += part.value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new Error('Photo is too large.'); }
      chunks.push(part.value);
    }
  }
  throw new Error('Photo is unavailable.');
}

export async function copyProjectImage(urls: string[], fetchProcoreFile: FetchFile) {
  for (const url of [...new Set(urls)]) {
    try {
      const input = await readMedia(url, fetchProcoreFile);
      const decoder = sharp(input, { limitInputPixels: 70_000_000 }).rotate();
      // Eliminate metadata and store a bounded JPEG that can be exported through the existing planner.
      const image = await decoder.resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
      if (image.byteLength > 2_000_000) continue;
      const thumbnail = await sharp(image).resize({ width: 320, height: 320, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
      return { image: new Uint8Array(image), thumbnail: new Uint8Array(thumbnail) };
    } catch (error) {
      if ((error as {status?: number})?.status === 429) throw error;
      // An unsupported or oversized original can still have a usable Procore thumbnail.
    }
  }
  throw new Error('Could not read this project photo.');
}
