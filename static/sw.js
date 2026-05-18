const CACHE_NAME = 'hermes-v1';
const STATIC_ASSETS = [
  '/',
  '/static/css/base.css',
  '/static/css/layout.css',
  '/static/css/landing.css',
  '/static/css/messages.css',
  '/static/css/components.css',
  '/static/css/input.css',
  '/static/css/mobile.css',
  '/static/css/statusbar.css',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((names) =>
      Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  if (e.request.url.includes('/api/') || e.request.url.includes('/static/js/')) return;
  e.respondWith(
    caches.match(e.request).then((res) => res || fetch(e.request))
  );
});
