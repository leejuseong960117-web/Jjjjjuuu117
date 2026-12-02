const CACHE_PREFIX = 'fixai-';
const CACHE_NAME = 'fixai-v2.0.0-cache';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const results = await Promise.allSettled(
      ASSETS.map(async url => {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (!res || !res.ok) throw new Error(`Asset fetch failed: ${url}`);
        await cache.put(url, res);
      })
    );
    const criticalFailed = results[0].status === 'rejected' && results[1].status === 'rejected';
    if (criticalFailed) {
      throw new Error('필수 앱 파일 캐싱에 실패했습니다');
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
          .map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);

  // Never cache external APIs, Supabase Auth/REST/Storage, or Authorization-bearing requests
  if (reqUrl.origin !== self.location.origin) return;
  if (event.request.headers.has('Authorization')) return;
  if (reqUrl.pathname.includes('/auth/') || reqUrl.pathname.includes('/rest/') || reqUrl.pathname.includes('/storage/')) return;

  event.respondWith(
    fetch(event.request)
      .then(res => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(event.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(event.request, { ignoreSearch: true });
        if (cached) return cached;
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html');
        }
        return new Response('오프라인 상태입니다.', { status: 503, statusText: 'Offline' });
      })
  );
});
