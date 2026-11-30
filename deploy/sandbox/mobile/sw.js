/*
 * Minimal service worker for installability.
 *
 * It caches only the public install assets. It deliberately never intercepts
 * "/", navigations, /api/*, requests carrying a token query, or WebSocket
 * traffic: those are authenticated responses and must always come from DSH.
 */
const CACHE_NAME = 'dsh-pwa-static-v1';
const STATIC_ASSETS = [
  '/manifest.webmanifest',
  '/install/',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/' || url.pathname.startsWith('/api/')) return;
  if (url.searchParams.has('token')) return;

  const asset = STATIC_ASSETS.find((path) => path === url.pathname);
  if (!asset) return;

  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request))
  );
});
