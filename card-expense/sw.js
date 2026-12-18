const CACHE = 'workmate-v2.3.5.1';   // v2.3.5: CS수당 출장 기간 원터치 달력(범위 선택) · 이메일 미인증 안내 · 당일(0박) 뒤 한 번 탭으로 기간
const CORE = [
  './',
  './index.html',
  './print.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/data.js',
  './js/learning.js',
  './js/cryptobox.js',
  './js/dup.js',
  './js/store.js',
  './js/sync.js',
  './js/ocr.js',
  './js/crop.js',
  './js/stamp.js',
  './js/xlsx.js',
  './js/print.js',
  './js/pdf.js',
  './js/receiptgrid.js',
  './js/search.js',
  './js/app.js',
  './js/batch.js',
  './js/template-data.js',
  './js/print-template.js',
  './js/cs-template-data.js',
  './js/cs-print-template.js',
  './js/allowance.js',
  './js/csprint.js',
  './vendor/jszip.min.js',
  './vendor/html2canvas.min.js',
  './vendor/tesseract.min.js',
  './icons/icon.svg',
  './icons/favicon-32.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/maskable-512.png',
  './icons/icon-1024.png'
];
const RUNTIME = 'cardexpense-runtime-v2.0.0';

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.allSettled(CORE.map(async url => {
      try {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (res.ok) await cache.put(url, res);
      } catch (e) { /* 개별 실패는 무시하고 나머지를 캐싱 */ }
    }));
    const entry = await cache.match('./index.html');
    if (!entry) throw new Error('index.html 캐싱 실패');
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => (k.indexOf('cardexpense-') === 0 || k.indexOf('workmate-') === 0) && k !== CACHE && k !== RUNTIME).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 앱 화면 이동: 네트워크 우선, 실패 시 캐시된 index (인쇄용 print.html 은 자기 캐시로 되돌아간다)
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const isApp = /\/(?:index\.html)?$/.test(url.pathname);
      try {
        const res = await fetch(req);
        // v2.1.8: 앱(index) 화면일 때만 index.html 캐시를 바꾼다.
        // (예전에는 print.html 등 다른 화면 이동도 index.html 캐시를 덮어썼다.)
        if (isApp && res && res.ok) {
          const cache = await caches.open(CACHE);
          cache.put('./index.html', res.clone()).catch(() => {});
        }
        return res;
      } catch (e) {
        const cache = await caches.open(CACHE);
        if (isApp) return (await cache.match('./index.html')) || new Response('오프라인입니다.', { status: 503 });
        const own = await cache.match(req, { ignoreSearch: true });
        return own || (await cache.match('./index.html')) || new Response('오프라인입니다.', { status: 503 });
      }
    })());
    return;
  }

  // 그 외: 캐시 우선 + 백그라운드 갱신
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req, { ignoreSearch: false });
    if (cached) {
      fetch(req).then(res => { if (res && res.ok) cache.put(req, res.clone()); }).catch(() => {});
      return cached;
    }
    try {
      const res = await fetch(req);
      if (res && res.ok) {
        const rt = await caches.open(RUNTIME);
        rt.put(req, res.clone()).catch(() => {});
        // OCR 엔진·언어 데이터는 앱 캐시에도 넣어 오프라인에서 바로 쓰도록
        if (/\/vendor\/(lang\/|worker|tesseract-core)/.test(url.pathname)) cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch (e) {
      return new Response('', { status: 504 });
    }
  })());
});
