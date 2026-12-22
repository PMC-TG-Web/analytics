// The HTML is the empty, server-rendered loading screen. Names, votes and awards
// arrive separately through the authenticated no-store API after hydration.
export async function prepareBanquetPage(): Promise<boolean> {
  // Next's development runtime needs a live connection to hydrate after a reload.
  if (process.env.NODE_ENV !== 'production' || !('serviceWorker' in navigator) || !('caches' in window)) return false;
  try {
    const path = location.pathname;
    const registration = await navigator.serviceWorker.register('/banquet-bucks-sw.js', {
      scope: '/banquet-bucks', updateViaCache: 'none',
    });
    const worker = registration.installing ?? registration.waiting ?? registration.active;
    if (!worker) return false;
    if (worker.state !== 'activated') {
      await new Promise<void>((resolve, reject) => {
        worker.addEventListener('statechange', () => {
          if (worker.state === 'activated') resolve();
          if (worker.state === 'redundant') reject(new Error('Service worker installation failed.'));
        });
      });
    }
    const page = await fetch(path, { cache: 'no-store', redirect: 'error' });
    if (!page.ok || !page.headers.get('content-type')?.includes('text/html')) return false;
    const documentCopy = new DOMParser().parseFromString(await page.clone().text(), 'text/html');
    if (!documentCopy.querySelector('main[data-banquet-page]')) return false;
    const assets = new Set<string>();
    for (const element of documentCopy.querySelectorAll('script[src],link[rel="stylesheet"],link[as="script"]')) {
      const url = new URL(element.getAttribute('src') || element.getAttribute('href'), location.origin);
      if (url.origin === location.origin && url.pathname.startsWith('/_next/static/')) assets.add(url.href);
    }
    if (!assets.size) return false;
    const cache = await caches.open('banquet-pages-v1');
    await Promise.all([...assets].map(async asset => {
      if (await cache.match(asset, { ignoreVary: true })) return;
      const response = await fetch(asset, { redirect: 'error' });
      if (!response.ok) throw new Error('Missing page asset');
      await cache.put(asset, response);
    }));
    await cache.put(path, page);
    return true;
  } catch {
    return false;
  }
}
