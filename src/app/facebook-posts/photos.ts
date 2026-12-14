import type { FacebookPost } from '@/lib/facebookPosts';

export const photoUrl = (id: string, thumb = false) => `/api/facebook-posts/photos?id=${id}${thumb ? '&size=thumb' : ''}`;
export async function readJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw Object.assign(new Error(body?.error || 'Could not reach the planner. Try again.'), {
    status: response.status, retryAfter: Number(response.headers.get('retry-after')) || undefined,
  });
  return body;
}
export async function uploadCopy(file: File) {
  const image = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1920 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Image conversion is unavailable.');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.89, 0.76, 0.6]) {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= 2_000_000) return blob;
    }
    throw new Error('Photo is too large.');
  } finally { image.close(); }
}
export async function downloadPost(post: FacebookPost) {
  const { strToU8, zipSync } = await import('fflate');
  const files: Record<string, Uint8Array> = { 'caption.txt': strToU8(post.caption) };
  for (const [i, id] of post.photoIds.entries()) {
    const response = await fetch(photoUrl(id), { cache: 'no-store' });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/jpeg'))
      throw new Error('A photo could not be downloaded. Try again.');
    files[`photo-${String(i + 1).padStart(2, '0')}.jpg`] = new Uint8Array(await response.arrayBuffer());
  }
  const url = URL.createObjectURL(new Blob([new Uint8Array(zipSync(files, { level: 0 }))], { type: 'application/zip' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${post.day}-${post.topic.replace(/[^a-z0-9]+/gi, '-').slice(0, 60) || 'facebook-post'}.zip`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}
