const CACHE_PREFIX = 'fixai-';
const CACHE_NAME = 'fixai-v2.3.10-cache';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest?v=20261203v236',
  './icon-192.png?v=20261203v236',
  './icon-512.png?v=20261203v236',
  './icon-512.png'
];

const STATIC_PATH_SET = new Set([
  '',
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png'
]);

function isStaticAppAsset(pathname) {
  const clean = pathname.replace(/^\/Jjjjjuuu117/, '');
  return STATIC_PATH_SET.has(clean);
}

function isEntryPath(pathname) {
  const clean = pathname.replace(/^\/Jjjjjuuu117/, '');
  return clean === '' || clean === '/' || clean === '/index.html';
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const results = await Promise.allSettled(
      ASSETS.map(async url => {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (!res || !res.ok || res.type !== 'basic') {
          throw new Error(`Asset fetch failed: ${url}`);
        }
        await cache.put(url, res);
      })
    );
    // 핵심 HTML과 매니페스트 확보 실패 시 설치 중단 -> 기존 정상 버전 캐시 보호
    const entryOk = results[0].status === 'fulfilled' || results[1].status === 'fulfilled';
    const manifestOk = results[2].status === 'fulfilled';
    if (!entryOk || !manifestOk) {
      await caches.delete(CACHE_NAME).catch(() => {});
      throw new Error('필수 앱 파일 캐싱 실패: 기존 정상 버전을 유지합니다');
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

  // 외부 API, Supabase Auth/REST/Storage, 인증 헤더 요청은 절대 캐싱하지 않음
  if (reqUrl.origin !== self.location.origin) return;
  if (event.request.headers.has('Authorization')) return;
  if (reqUrl.pathname.includes('/auth/') || reqUrl.pathname.includes('/rest/') || reqUrl.pathname.includes('/storage/')) return;
  if (!isStaticAppAsset(reqUrl.pathname)) return;

  event.respondWith((async () => {
    try {
      const res = await fetch(event.request);
      if (res && res.status === 200 && res.type === 'basic') {
        const cache = await caches.open(CACHE_NAME);
        const cacheKey = isEntryPath(reqUrl.pathname) ? './index.html' : event.request;
        event.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}));
      }
      return res;
    } catch {
      const cache = await caches.open(CACHE_NAME);
      const entry = isEntryPath(reqUrl.pathname);
      let cached = await cache.match(event.request, { ignoreSearch: entry });
      if (!cached && (entry || event.request.mode === 'navigate')) {
        cached = (await cache.match('./index.html')) || (await cache.match('./'));
      }
      if (cached) return cached;
      return new Response('오프라인 상태이며 캐시된 앱 파일이 없습니다. 온라인 연결 후 다시 접속해 주세요.', {
        status: 503,
        statusText: 'Offline',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }
  })());
});
