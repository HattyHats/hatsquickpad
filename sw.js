const CACHE_NAME = 'quickpad-v162';
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './qp-crypto.js',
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
// Mermaid, Mammoth and PDF.js are loaded on demand and cached by the runtime
// fetch handler the first time they are actually needed.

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
          if (cache !== CACHE_NAME) {
            return caches.delete(cache);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// Network-First Strategy for static GET assets (never caches workspace/burn query URLs)
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (!event.request.url.startsWith('http')) return;

  const url = event.request.url;
  if (url.includes('firestore.googleapis.com') ||
      url.includes('identitytoolkit.googleapis.com') ||
      url.includes('firebaseio.com')) {
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch (e) {
    return;
  }

  const isSameOrigin = parsedUrl.origin === self.location.origin;
  const hasSensitiveQuery = isSameOrigin && (
    parsedUrl.searchParams.has('view') ||
    parsedUrl.searchParams.has('burn') ||
    parsedUrl.searchParams.has('pad') ||
    parsedUrl.searchParams.has('protected')
  );

  // Normalize same-origin versioned static assets (?v=...) so they share one cache entry
  const cacheKeyUrl = isSameOrigin && !hasSensitiveQuery
    ? parsedUrl.origin + parsedUrl.pathname
    : event.request;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && !hasSensitiveQuery && (response.type === 'basic' || response.type === 'cors')) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(cacheKeyUrl, clone).catch(() => {});
          }).catch(() => {});
        }
        return response;
      })
      .catch(() => {
        return caches.match(cacheKeyUrl, { ignoreSearch: true }).then((cached) => {
          if (cached) return cached;
          if (event.request.mode === 'navigate' && event.request.destination === 'document') {
            return caches.match('./index.html', { ignoreSearch: true }).then((cachedDoc) => {
              return cachedDoc || new Response('', { status: 503, statusText: 'Offline' });
            });
          }
          return caches.match(event.request, { ignoreSearch: true }).then((fallback) => {
            return fallback || new Response('', { status: 503, statusText: 'Offline' });
          });
        });
      })
  );
});
