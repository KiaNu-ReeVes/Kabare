const BUILD_ID = '__KAVARE_BUILD_ID__';
const CACHE_NAME = `kavare-shell-${BUILD_ID}`;
const APP_SHELL = ['/app.css', '/design-system.css', '/assets/fonts/geist-latin.woff2', '/assets/fonts/geist-latin-ext.woff2', '/assets/fonts/estedad-light.ttf', '/assets/fonts/estedad-regular.ttf', '/assets/fonts/estedad-bold.ttf', '/landing.css', '/app-shell.html', '/icons.svg', '/manifest.webmanifest', '/icon.svg', '/offline.html'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(key => key.startsWith('kavare-shell-') && key !== CACHE_NAME).map(key => caches.delete(key))))
    .then(() => self.clients.claim())
    .then(async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      clients.forEach(client => client.postMessage({ type: 'KAVARE_UPDATE_READY', buildId: BUILD_ID }));
    }));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(async () => (await caches.match('/offline.html')) || Response.error()));
    return;
  }

  if (!APP_SHELL.includes(url.pathname) && !url.pathname.startsWith('/dist/assets/')) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    try {
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    } catch {
      return cached || Response.error();
    }
  })());
});
