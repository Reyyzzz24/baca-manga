// Cloudflare Worker: menyajikan file app (folder public/) dan menjadi proxy ke MangaDex.
// MangaDex tidak mengirim header CORS dan menolak gambar yang di-hotlink,
// jadi semua request API dan gambar dari app harus lewat sini.

const API_BASE = 'https://api.mangadex.org';
const MU_BASE = 'https://api.mangaupdates.com/v1';

// MangaDex mewajibkan User-Agent yang jujur (tidak menyamar jadi browser).
const USER_AGENT = 'BacaMangaPribadi/1.0 (aplikasi baca pribadi, non-komersial)';

// Hanya endpoint baca yang dibutuhkan app yang diteruskan.
const ALLOWED_API_PREFIXES = [
  '/manga',
  '/chapter',
  '/at-home/server/',
  '/cover',
  '/group',
  '/author',
  '/statistics/manga',
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, url);
    }
    if (url.pathname === '/img') {
      return handleImage(request, url);
    }
    if (url.pathname.startsWith('/mu/')) {
      return handleMangaUpdates(request, url);
    }
    // Semua path lain: file statis dari folder public/
    return env.ASSETS.fetch(request);
  },
};

async function handleApi(request, url) {
  if (request.method !== 'GET') {
    return json({ error: 'Hanya GET yang diizinkan' }, 405);
  }

  const path = url.pathname.slice('/api'.length); // "/manga/..." dst.
  const allowed = ALLOWED_API_PREFIXES.some(
    (p) => path === p || path.startsWith(p.endsWith('/') ? p : p + '/')
  );
  if (!allowed) {
    return json({ error: 'Endpoint tidak diizinkan' }, 403);
  }

  // Data server gambar (at-home) berisi token sementara, jangan di-cache.
  const isAtHome = path.startsWith('/at-home/');
  const cacheTtl = isAtHome ? 0 : 120;

  let upstream;
  try {
    upstream = await fetch(API_BASE + path + url.search, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      cf: isAtHome ? { cacheTtl: 0 } : { cacheTtl, cacheEverything: true },
    });
  } catch (err) {
    return json({ error: 'Gagal menghubungi MangaDex', detail: String(err) }, 502);
  }

  const headers = new Headers();
  headers.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json');
  headers.set('Cache-Control', isAtHome ? 'no-store' : `private, max-age=${cacheTtl}`);
  for (const h of ['Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Retry-After']) {
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

// MangaUpdates: hanya info seri (GET), dipakai untuk melacak chapter terbaru
// judul yang tidak bisa dibaca di app. API-nya tidak mengizinkan panggilan langsung dari browser.
async function handleMangaUpdates(request, url) {
  if (request.method !== 'GET') {
    return json({ error: 'Hanya GET yang diizinkan' }, 405);
  }
  const m = url.pathname.match(/^\/mu\/series\/(\d{1,20})$/);
  if (!m) {
    return json({ error: 'Endpoint tidak diizinkan' }, 403);
  }
  let upstream;
  try {
    upstream = await fetch(`${MU_BASE}/series/${m[1]}`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      cf: { cacheTtl: 1800, cacheEverything: true },
    });
  } catch (err) {
    return json({ error: 'Gagal menghubungi MangaUpdates' }, 502);
  }
  const headers = new Headers();
  headers.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json');
  headers.set('Cache-Control', 'private, max-age=600');
  return new Response(upstream.body, { status: upstream.status, headers });
}

function isAllowedImageHost(hostname) {
  return (
    hostname === 'uploads.mangadex.org' ||
    hostname.endsWith('.mangadex.network') ||
    hostname.endsWith('.mangadex.org')
  );
}

async function handleImage(request, url) {
  if (request.method !== 'GET') {
    return new Response('Hanya GET yang diizinkan', { status: 405 });
  }

  const raw = url.searchParams.get('u');
  let target;
  try {
    target = new URL(raw);
  } catch {
    return new Response('Parameter u tidak valid', { status: 400 });
  }
  // Cegah Worker dipakai sebagai proxy terbuka ke situs lain.
  if (target.protocol !== 'https:' || !isAllowedImageHost(target.hostname)) {
    return new Response('Host gambar tidak diizinkan', { status: 403 });
  }

  const isCover = target.pathname.startsWith('/covers/');
  const ttl = isCover ? 60 * 60 * 24 * 30 : 60 * 60 * 24 * 7;

  let upstream;
  try {
    upstream = await fetch(target.toString(), {
      headers: { 'User-Agent': USER_AGENT },
      cf: { cacheTtl: ttl, cacheEverything: true },
    });
  } catch (err) {
    return new Response('Gagal mengambil gambar', { status: 502 });
  }

  if (!upstream.ok) {
    return new Response('Gambar tidak tersedia', { status: upstream.status });
  }

  const headers = new Headers();
  headers.set('Content-Type', upstream.headers.get('Content-Type') || 'image/jpeg');
  headers.set('Cache-Control', `public, max-age=${ttl}, immutable`);
  return new Response(upstream.body, { status: 200, headers });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
