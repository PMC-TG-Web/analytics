// Only the three empty Banquet Bucks pages and their static Next assets are
// available offline. Authentication, permissions and banquet data always use the network.
const cacheName = 'banquet-pages-v1';
const pages = new Set(['/banquet-bucks', '/banquet-bucks/auction', '/banquet-bucks/voting']);

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET') return;
  const page = request.mode === 'navigate' && pages.has(url.pathname);
  const asset = url.pathname.startsWith('/_next/static/');
  if (!page && !asset) return;
  event.respondWith((async () => {
    let response;
    try {
      response = await fetch(request);
      if (response.status < 500) return response;
    } catch { /* Use the last fully prepared page during an outage. */ }
    const cache = await caches.open(cacheName);
    return await cache.match(page ? url.pathname : request, { ignoreVary: true }) || response || Response.error();
  })());
});
