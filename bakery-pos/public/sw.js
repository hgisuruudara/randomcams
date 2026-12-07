// Keeps a copy of the app so it opens even when the laptop server is
// unreachable. Browsers only run this on the laptop itself (localhost)
// or over HTTPS; on a phone over plain http:// it is skipped.
const CACHE = 'till-v11';
const SHELL = ['/', '/index.html', '/app.css', '/app.js', '/receipt.js', '/shared/calc.js',
  '/vendor/qrcode.js', '/vendor/qrcode_UTF8.js', '/manifest.webmanifest', '/icons/favicon-64.png', '/brand/logo-256.webp', '/brand/receipt-logo.png',
  '/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  // network first, so updates show at once; cache when offline
  e.respondWith(fetch(e.request).then((res) => {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy));
    return res;
  }).catch(() => caches.match(e.request).then((r) => r || caches.match('/index.html'))));
});
