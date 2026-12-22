const CACHE_NAME = 'quickpad-v173';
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

// Network-First Strategy for static GET assets (never caches workspace/burn query URLs)
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const parsedUrl = new URL(event.request.url);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return;
  if (parsedUrl.origin !== self.location.origin) return;

  const hasSensitiveQuery = (
    parsedUrl.searchParams.has('view') ||
    parsedUrl.searchParams.has('burn') ||
    parsedUrl.searchParams.has('pad') ||
    parsedUrl.searchParams.has('protected') ||
    parsedUrl.searchParams.has('pin')
  );

  // Normalize same-origin versioned static assets (?v=...) so they share one cache entry
  const cacheKeyUrl = parsedUrl.origin + parsedUrl.pathname;
  const scopedIndex = new URL('./index.html', self.registration.scope).href;

  let cacheWrite;
  const result =
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && !hasSensitiveQuery && response.type === 'basic') {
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
        if (!hasSensitiveQuery) {
          const cached = await cache.match(cacheKeyUrl);
          if (cached) return cached;
        }
        if (event.request.mode === 'navigate' && event.request.destination === 'document') {
          const shell = await cache.match(scopedIndex);
          if (shell) return shell;
        }
        return new Response('', { status: 503, statusText: 'Offline' });
      });
  event.respondWith(result);
  event.waitUntil(result.then(() => cacheWrite));
});
