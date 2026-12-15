// Service worker: lets the home-screen app open quickly and show its interface
// without a connection. Planning still needs the network (routing, map data).
//
// - The app's own files: network first (so updates show up at once), cached copy
//   when offline.
// - Leaflet and the Inter font: cached after first use.
// - Map tiles, search, routing and OpenStreetMap data: never cached here.
const CACHE = 'scenic-route-v4';
const SHELL = [
  './', './index.html', './styles.css', './planner.js', './roads.js', './services.js', './tiles.js', './app.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/apple-touch-icon.png',
];
const LIBS = ['https://unpkg.com/leaflet@', 'https://fonts.googleapis.com/', 'https://fonts.gstatic.com/'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    e.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then(c => c.put(req, copy));
          }
          return res;
        })
        // Offline: assets are requested as app.js?v=N, so match ignoring the query.
        .catch(() => caches.match(req, { ignoreSearch: true })
          .then(hit => hit || (req.mode === 'navigate' ? caches.match('./index.html') : undefined))),
    );
    return;
  }

  if (LIBS.some(prefix => req.url.startsWith(prefix))) {
    e.respondWith(
      caches.match(req).then(hit => hit || fetch(req).then(res => {
        if (res.ok || res.type === 'opaque') {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return res;
      })),
    );
  }
  // Everything else (tiles, APIs) goes straight to the network.
});
