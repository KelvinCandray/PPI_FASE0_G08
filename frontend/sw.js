const STATIC_CACHE = 'carga-static-v4';
const DATA_CACHE = 'carga-data-v4';
const APP_SHELL = ['/', '/index.html', '/manifest.json'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== STATIC_CACHE && k !== DATA_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // 1. Peticiones GET a /api/v1/: Network-first con respaldo en caché para lectura offline (RNF-06)
  if (event.request.method === 'GET' && url.pathname.startsWith('/api/v1/')) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(DATA_CACHE).then((cache) => cache.put(event.request, clone));
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // 2. Peticiones de escritura (POST/PUT/DELETE) o /mock/: siempre red directa (no se encolan - RNF-06)
  if (event.request.method !== 'GET' || url.pathname.startsWith('/mock/')) {
    event.respondWith(fetch(event.request));
    return;
  }

  // 3. Recursos estáticos de la PWA: Cache-first con actualización en red
  event.respondWith(
    caches.match(event.request).then((cached) => {
      return (
        cached ||
        fetch(event.request).then((resp) => {
          const clone = resp.clone();
          caches.open(STATIC_CACHE).then((c) => c.put(event.request, clone));
          return resp;
        })
      );
    })
  );
});