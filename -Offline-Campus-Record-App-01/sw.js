// Cache only the application shell. API requests and attendance data never enter Cache Storage.
const cacheName = 'campus-shell-v9';
const assets = ['/app','/help','/home.html','/help.html','/website.css','/website.js','/demo.js','/register.webmanifest','/campus-scene.png','/', '/index.html', '/style.css', '/app.js', '/attendance-service.js', '/campus.svg', '/hall.svg', '/inter.woff2',
  '/campus.css', '/campus.js', '/reports.js', '/vendor/exceljs.min.js', '/vendor/pdfmake.min.js', '/vendor/vfs_fonts.js'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(names => Promise.all(names
    .filter(name => name.startsWith('campus-shell-') && name !== cacheName)
    .map(name => caches.delete(name)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !assets.includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(() => caches.match(url.pathname)));
});
