// Service worker: menyimpan file app supaya cepat dibuka, dan cache sampul.
// Naikkan VERSION setiap kali kamu mengubah file app, supaya iPhone mengambil versi baru.
const VERSION = 'v3';
const SHELL_CACHE = `shell-${VERSION}`;
const COVER_CACHE = 'covers-v1';
const MAX_COVERS = 400;

const SHELL = [
  '/',
  '/app.js',
  '/styles.css',
  '/manifest.webmanifest',
  '/icons/icon-180.png',
  '/icons/icon-192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k.startsWith('shell-') && k !== SHELL_CACHE).map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Data API selalu langsung ke jaringan (supaya update chapter selalu segar)
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/mu/')) return;

  // Sampul: ambil dari cache dulu
  if (url.pathname === '/img') {
    const target = url.searchParams.get('u') || '';
    if (target.includes('/covers/')) event.respondWith(coverFirst(req));
    return; // halaman chapter: langsung jaringan
  }

  // File app: tampilkan versi cache, perbarui di belakang
  event.respondWith(staleWhileRevalidate(req));
});

async function staleWhileRevalidate(req) {
  const cache = await caches.open(SHELL_CACHE);
  const key = req.mode === 'navigate' ? '/' : req;
  const cached = await cache.match(key);
  const network = fetch(req)
    .then((res) => {
      if (res.ok) cache.put(key, res.clone());
      return res;
    })
    .catch(() => cached);
  return cached || network;
}

async function coverFirst(req) {
  const cache = await caches.open(COVER_CACHE);
  const cached = await cache.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    trim(cache);
  }
  return res;
}

async function trim(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_COVERS) return;
  await Promise.all(keys.slice(0, keys.length - MAX_COVERS).map((k) => cache.delete(k)));
}
