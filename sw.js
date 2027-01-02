const CACHE_NAME = 'quickpad-v197';
const LEGACY_QUICKPAD_CACHE = /^quickpad-v[0-9]+$/;
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './qp-crypto.js',
  './sync-engine.js',
  './boot-vendor.js',
  './boot-splash.js',
  './boot-sw.js',
  './sandbox.html',
  './vendor/fonts.css',
  './vendor/atom-one-dark.min.css',
  './vendor/katex/katex.min.css',
  './vendor/marked.min.js',
  './vendor/purify.min.js',
  './vendor/crypto-js.min.js',
  './vendor/highlight.min.js',
  './vendor/katex/katex.min.js',
  './vendor/katex/auto-render.min.js',
  './vendor/firebase-app-compat.js',
  './vendor/firebase-firestore-compat.js',
  './vendor/pdf.worker.min.js',
  './icon.png',
  './icon-192.png',
  './icon-512.png',
  './manifest.json'
];
// Fetch these after the shell is usable. They still execute only on demand.
const OPTIONAL_ASSETS = [
  './vendor/mermaid.min.js',
  './vendor/mammoth.browser.min.js',
  './vendor/pdf.min.js'
];

// A freshly loaded document may already be on this release when the
// new worker takes control. Return only the public cache/build identifier.
self.addEventListener('message', event => {
  if (event.data === 'QP_BUILD' && event.ports && event.ports[0]) {
    event.ports[0].postMessage(CACHE_NAME);
  }
});

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cache) => {
          if (cache !== CACHE_NAME && LEGACY_QUICKPAD_CACHE.test(cache)) {
            return caches.delete(cache);
          }
        })
      );
    }).then(() => self.clients.claim()).then(async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(OPTIONAL_ASSETS.map(path => cache.add(path)));
    })
  );
});

// Only cache known application files, never arbitrary same-origin responses.
const STATIC_URLS = new Set([...ASSETS, ...OPTIONAL_ASSETS].map(path =>
  new URL(path, self.registration.scope).href
));
const FONT_ROOT = new URL('./vendor/', self.registration.scope).href;
const SCOPED_INDEX = new URL('./index.html', self.registration.scope).href;
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const parsedUrl = new URL(event.request.url);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return;
  if (parsedUrl.origin !== self.location.origin) return;

  const cacheKeyUrl = parsedUrl.origin + parsedUrl.pathname;
  const isFont = cacheKeyUrl.startsWith(FONT_ROOT) &&
    /^(?:katex\/)?fonts\/[\w.-]+\.woff2$/.test(cacheKeyUrl.slice(FONT_ROOT.length));
  const knownAsset = STATIC_URLS.has(cacheKeyUrl) || isFont;
  const safeQuery = !parsedUrl.search || /^\?v=\d+$/.test(parsedUrl.search) ||
    (cacheKeyUrl === new URL('./sandbox.html', self.registration.scope).href &&
      /^\?r=[A-Za-z0-9]{8}$/.test(parsedUrl.search));
  const cacheable = knownAsset && safeQuery;

  let cacheWrite;
  const result =
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && cacheable && !response.redirected && response.type === 'basic') {
          const clone = response.clone();
          cacheWrite = caches.open(CACHE_NAME)
            .then(cache => cache.put(cacheKeyUrl, clone))
            .catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        // A shared-link navigation can load the cached shell, never a cached shared URL.
        if (cacheable) {
          const cached = await cache.match(cacheKeyUrl);
          if (cached) return cached;
        }
        if (event.request.mode === 'navigate' && event.request.destination === 'document') {
          const shell = await cache.match(SCOPED_INDEX);
          if (shell) return shell;
        }
        return new Response('', { status: 503, statusText: 'Offline' });
      });
  event.respondWith(result);
  event.waitUntil(result.then(() => cacheWrite));
});
