// Baca Manga — PWA pribadi untuk iPhone, data dari MangaDex API.
// Semua request lewat Worker (/api/* dan /img) karena MangaDex mewajibkan proxy.

/* =========================================================
   Penyimpanan lokal
   ========================================================= */
const STORE_KEY = 'bacamanga:v1';
const ALL_RATINGS = ['safe', 'suggestive', 'erotica', 'pornographic'];

const defaultSettings = () => ({
  langs: ['id', 'en'],            // urutan = prioritas
  ratings: ['safe', 'suggestive'],
  readerMode: 'auto',              // auto | vertical | rtl | ltr
  dataSaver: false,
  autoCheckMinutes: 30,
});

const defaultState = () => ({
  library: {},   // mangaId -> entri pustaka
  read: {},      // chapterId -> waktu selesai dibaca (ms)
  lastRead: {},  // mangaId -> { chapterId, num, at }
  settings: defaultSettings(),
  lastCheckAt: 0,
  installHintDismissed: false,
});

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    return {
      ...defaultState(),
      ...parsed,
      settings: { ...defaultSettings(), ...(parsed.settings || {}) },
    };
  } catch {
    return defaultState();
  }
}

let state = loadState();

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch (err) {
    toast('Penyimpanan penuh atau tidak tersedia');
  }
}

/* =========================================================
   API MangaDex (lewat proxy Worker)
   ========================================================= */
const MIN_GAP_MS = 260; // ~4 request/detik, di bawah batas 5/detik MangaDex
let lastRequestAt = 0;
let queue = Promise.resolve();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function schedule(fn) {
  const run = queue.then(async () => {
    const wait = lastRequestAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    return fn();
  });
  queue = run.catch(() => {});
  return run;
}

// Ubah objek jadi query string gaya MangaDex: a[]=1&a[]=2&order[chapter]=desc
function qs(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      v.forEach((x) => parts.push(`${k}[]=${encodeURIComponent(x)}`));
    } else if (typeof v === 'object') {
      for (const [k2, v2] of Object.entries(v)) parts.push(`${k}[${k2}]=${encodeURIComponent(v2)}`);
    } else {
      parts.push(`${k}=${encodeURIComponent(v)}`);
    }
  }
  return parts.length ? '?' + parts.join('&') : '';
}

async function api(path, params = {}, attempt = 0) {
  let res;
  try {
    res = await schedule(() => fetch('/api' + path + qs(params)));
  } catch {
    throw new Error('Tidak ada koneksi internet');
  }

  if (res.status === 429 && attempt < 2) {
    const retryAfter = Number(res.headers.get('Retry-After')) || 0;
    const retryAt = Number(res.headers.get('X-RateLimit-Retry-After')) || 0; // unix detik
    let waitMs = retryAfter ? retryAfter * 1000 : retryAt ? retryAt * 1000 - Date.now() : 3000;
    waitMs = Math.min(Math.max(waitMs, 1000), 60000);
    await sleep(waitMs);
    return api(path, params, attempt + 1);
  }

  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.result === 'error') {
    const msg = data?.errors?.[0]?.detail || data?.error || `Error ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

const proxied = (url) => '/img?u=' + encodeURIComponent(url);

/* =========================================================
   AniList (katalog lengkap) & MangaUpdates (info rilis)
   AniList dipanggil langsung dari iPhone; MangaUpdates lewat Worker (/mu/...).
   ========================================================= */
const ANILIST_URL = 'https://graphql.anilist.co';
const AL_GAP_MS = 700; // AniList membatasi ~30 request/menit
let alLast = 0;
let alQueue = Promise.resolve();

function alSchedule(fn) {
  const run = alQueue.then(async () => {
    const wait = alLast + AL_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    alLast = Date.now();
    return fn();
  });
  alQueue = run.catch(() => {});
  return run;
}

async function anilist(query, variables = {}, attempt = 0) {
  let res;
  try {
    res = await alSchedule(() =>
      fetch(ANILIST_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query, variables }),
      })
    );
  } catch {
    throw new Error('Tidak ada koneksi internet');
  }
  if (res.status === 429 && attempt < 1) {
    const waitMs = Math.min((Number(res.headers.get('Retry-After')) || 60) * 1000, 65000);
    toast(`AniList sedang sibuk, coba lagi dalam ${Math.round(waitMs / 1000)} detik…`);
    await sleep(waitMs);
    return anilist(query, variables, attempt + 1);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.errors?.length) {
    throw new Error(data?.errors?.[0]?.message || `AniList error ${res.status}`);
  }
  return data.data;
}

async function muSeries(id) {
  let res;
  try {
    res = await fetch('/mu/series/' + id);
  } catch {
    throw new Error('Tidak ada koneksi internet');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(`MangaUpdates error ${res.status}`);
  return data;
}

const AL_CARD_FIELDS = 'id title { romaji english } coverImage { large color } status format countryOfOrigin chapters';
const Q_SEARCH = `query ($search: String, $page: Int, $sort: [MediaSort], $country: CountryCode) {
  Page(page: $page, perPage: 24) {
    pageInfo { hasNextPage }
    media(search: $search, type: MANGA, sort: $sort, isAdult: false, countryOfOrigin: $country) { ${AL_CARD_FIELDS} }
  }
}`;
const Q_TITLE = `query ($id: Int) {
  Media(id: $id, type: MANGA) {
    id idMal title { romaji english native } synonyms status format countryOfOrigin chapters volumes
    coverImage { extraLarge large color } genres averageScore startDate { year }
    description(asHtml: false)
    externalLinks { site url type language }
    staff(perPage: 3, sort: RELEVANCE) { edges { role node { name { full } } } }
  }
}`;
const Q_LINKS = `query ($id: Int) { Media(id: $id) { externalLinks { site url type language } } }`;

const AL_STATUS = { FINISHED: 'Tamat', RELEASING: 'Berjalan', HIATUS: 'Hiatus', CANCELLED: 'Dibatalkan', NOT_YET_RELEASED: 'Belum rilis' };
const alTitle = (m) => m.title?.english || m.title?.romaji || 'Tanpa judul';
const alKind = (m) =>
  m.format === 'ONE_SHOT' ? 'Oneshot'
  : m.countryOfOrigin === 'KR' ? 'Manhwa'
  : m.countryOfOrigin === 'CN' || m.countryOfOrigin === 'TW' ? 'Manhua'
  : 'Manga';
const LINK_LANG = { Indonesian: 'ID', English: 'EN', Japanese: 'JP', Korean: 'KR', Chinese: 'CN', Thai: 'TH', French: 'FR', Spanish: 'ES', German: 'DE' };

function stripHtml(text) {
  return (text || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Tautan resmi: platform baca dulu, lalu info penerbit; bahasa Indonesia & Inggris diutamakan.
function officialLinks(links) {
  const langRankOf = (l) => ({ Indonesian: 0, English: 1, Japanese: 2 })[l.language] ?? 3;
  return (links || [])
    .filter((l) => l.type !== 'SOCIAL' && /^https:\/\//.test(l.url || ''))
    .sort((a, b) => (a.type === 'STREAMING' ? 0 : 1) - (b.type === 'STREAMING' ? 0 : 1) || langRankOf(a) - langRankOf(b));
}

function linksHtml(links) {
  if (!links.length) return '<p class="muted">Belum ada tautan resmi yang tercatat.</p>';
  return `<div class="olinks">${links
    .map(
      (l) => `<a class="olink" href="${esc(l.url)}" target="_blank" rel="noopener">
        <span class="olink-site">${esc(l.site)}</span>
        ${l.language ? `<span class="pill">${esc(LINK_LANG[l.language] || l.language.slice(0, 2).toUpperCase())}</span>` : ''}
        <span class="olink-type ${l.type === 'STREAMING' ? 'read' : ''}">${l.type === 'STREAMING' ? 'Baca' : 'Info'} ↗</span>
      </a>`
    )
    .join('')}</div>`;
}

// Cadangan kalau AniList tidak bisa dihubungi: tautan resmi yang dicatat MangaDex
function mangaDexOfficialLinks(links = {}) {
  const out = [];
  const add = (site, url, type, language) => url && /^https:\/\//.test(url) && out.push({ site, url, type, language });
  add('Terjemahan resmi', links.engtl, 'STREAMING', 'English');
  add('Rilis asli', links.raw, 'STREAMING', 'Japanese');
  if (links.bw) add('BookWalker', 'https://bookwalker.jp/' + links.bw, 'INFO', 'Japanese');
  add('Amazon', links.amz, 'INFO');
  add('eBookJapan', links.ebj, 'INFO', 'Japanese');
  add('CDJapan', links.cdj, 'INFO', 'Japanese');
  return out;
}

// ID MangaUpdates di data MangaDex ditulis dalam base36 (mis. "pb8uwds")
function muIdFromLinks(links) {
  const mu = links?.mu;
  if (!mu || !/^[0-9a-z]{7}$/i.test(mu)) return null; // ID lama (angka pendek) tidak didukung API v1
  const n = parseInt(mu, 36);
  return Number.isSafeInteger(n) ? String(n) : null;
}

// Cari judul AniList yang sama di MangaDex (dicocokkan lewat ID AniList / MAL)
const mdMatchCache = new Map();
async function findMangaDexMatch(al) {
  if (mdMatchCache.has(al.id)) return mdMatchCache.get(al.id);
  const titles = [...new Set([al.title?.english, al.title?.romaji, ...(al.synonyms || []).slice(0, 2)].filter(Boolean))].slice(0, 3);
  let found = null;
  for (const t of titles) {
    const d = await api('/manga', { title: t, limit: 10, contentRating: ALL_RATINGS });
    found =
      d.data.find((m) => String(m.attributes.links?.al) === String(al.id)) ||
      (al.idMal ? d.data.find((m) => String(m.attributes.links?.mal) === String(al.idMal)) : null);
    if (found) break;
  }
  mdMatchCache.set(al.id, found || null);
  return found || null;
}

async function countReadable(mdId) {
  const d = await api(`/manga/${mdId}/feed`, {
    limit: 100,
    translatedLanguage: state.settings.langs,
    contentRating: ALL_RATINGS,
  });
  return d.data.filter((c) => !c.attributes.externalUrl && c.attributes.pages > 0).length;
}

/* =========================================================
   Helper data MangaDex
   ========================================================= */
function coverUrl(manga, size = 256) {
  const rel = manga.relationships?.find((r) => r.type === 'cover_art');
  const file = rel?.attributes?.fileName;
  return file ? proxied(`https://uploads.mangadex.org/covers/${manga.id}/${file}.${size}.jpg`) : '';
}

function pickLang(obj) {
  if (!obj) return '';
  for (const l of [...state.settings.langs, 'en', 'ja-ro', 'ja']) if (obj[l]) return obj[l];
  return Object.values(obj)[0] || '';
}

function mangaTitle(m) {
  const a = m.attributes;
  return a.title?.en || Object.values(a.title || {})[0] || pickLang(a.altTitles?.find((t) => t.en) || {}) || 'Tanpa judul';
}

function cleanDescription(text) {
  return (text || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // link markdown -> teks
    .replace(/[*_]{1,3}([^*_]+)[*_]{1,3}/g, '$1')
    .replace(/^-{3,}$/gm, '')
    .trim();
}

const numVal = (n) => (n == null || n === '' ? -1 : parseFloat(n));
const langRank = (lang) => {
  const i = state.settings.langs.indexOf(lang);
  return i === -1 ? 99 : i;
};

function normChapter(c) {
  const a = c.attributes;
  const groups = (c.relationships || [])
    .filter((r) => r.type === 'scanlation_group')
    .map((r) => ({ id: r.id, name: r.attributes?.name }))
    .filter((g) => g.name);
  const mangaRel = (c.relationships || []).find((r) => r.type === 'manga');
  return {
    id: c.id,
    mangaId: mangaRel?.id,
    mangaTitle: mangaRel?.attributes ? mangaTitle(mangaRel) : '',
    originalLanguage: mangaRel?.attributes?.originalLanguage || null,
    num: a.chapter,
    vol: a.volume,
    title: a.title || '',
    lang: a.translatedLanguage,
    pages: a.pages,
    external: a.externalUrl || null,
    readableAt: Date.parse(a.readableAt || a.publishAt || a.createdAt) || 0,
    groups,
  };
}

function sortChaptersDesc(list) {
  return list.sort(
    (a, b) =>
      numVal(b.num) - numVal(a.num) ||
      langRank(a.lang) - langRank(b.lang) ||
      b.readableAt - a.readableAt
  );
}

function chapterLabel(c) {
  if (c.num == null || c.num === '') return 'Oneshot';
  return `Ch. ${c.num}`;
}

const isReadable = (c) => !c.external && c.pages > 0;

// Cari chapter sebelum/sesudah, utamakan grup & bahasa yang sama.
function neighbors(list, current) {
  const readable = list.filter(isReadable);
  const cur = numVal(current.num);
  const currentGroups = new Set(current.groups.map((g) => g.id));
  const score = (c) =>
    (c.groups.some((g) => currentGroups.has(g.id)) ? 0 : 10) +
    (c.lang === current.lang ? 0 : 5) +
    langRank(c.lang);
  const pick = (cands) => cands.sort((a, b) => score(a) - score(b))[0] || null;

  const higher = readable.filter((c) => numVal(c.num) > cur);
  const lower = readable.filter((c) => numVal(c.num) < cur);
  const nextNum = Math.min(...higher.map((c) => numVal(c.num)));
  const prevNum = Math.max(...lower.map((c) => numVal(c.num)));
  return {
    next: higher.length ? pick(higher.filter((c) => numVal(c.num) === nextNum)) : null,
    prev: lower.length ? pick(lower.filter((c) => numVal(c.num) === prevNum)) : null,
  };
}

const chapterCache = new Map(); // mangaId -> daftar chapter

async function fetchAllChapters(mangaId) {
  const out = [];
  let offset = 0;
  while (true) {
    const d = await api(`/manga/${mangaId}/feed`, {
      limit: 500,
      offset,
      translatedLanguage: state.settings.langs,
      includes: ['scanlation_group'],
      contentRating: ALL_RATINGS,
      order: { volume: 'desc', chapter: 'desc' },
    });
    out.push(...d.data);
    offset += d.data.length;
    if (!d.data.length || offset >= d.total || offset >= 9500) break;
  }
  const now = Date.now();
  const list = sortChaptersDesc(out.map(normChapter).filter((c) => c.readableAt <= now));
  chapterCache.set(mangaId, list);
  return list;
}

/* =========================================================
   Utilitas UI
   ========================================================= */
const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function timeAgo(ms) {
  if (!ms) return '';
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 60) return 'baru saja';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} mnt lalu`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} jam lalu`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} hari lalu`;
  return new Date(ms).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
}

const LANG_LABEL = { id: 'ID', en: 'EN', ja: 'JA', 'es-la': 'ES', 'pt-br': 'PT' };
const STATUS_LABEL = { ongoing: 'Berjalan', completed: 'Tamat', hiatus: 'Hiatus', cancelled: 'Dibatalkan' };

function errorBox(err, retryHash) {
  return `<div class="empty"><p>Gagal memuat: ${esc(err.message)}</p>
    <button class="btn" onclick="location.hash='${retryHash}';dispatchEvent(new HashChangeEvent('hashchange'))">Coba lagi</button></div>`;
}

function mangaCard(m) {
  return `<a class="card" href="${m.href || `#/manga/${m.id}`}">
    <div class="cover">${m.cover ? `<img src="${esc(m.cover)}" alt="" loading="lazy">` : ''}
      ${m.badge ? `<span class="badge">${esc(m.badge)}</span>` : ''}</div>
    <div class="card-title">${esc(m.title)}</div>
    ${m.sub ? `<div class="card-sub">${esc(m.sub)}</div>` : ''}
  </a>`;
}

/* =========================================================
   Pustaka & cek update otomatis
   ========================================================= */
function totalNew() {
  return Object.values(state.library).reduce((n, e) => n + (e.newCount || 0), 0);
}

function updateBadges() {
  const n = totalNew();
  const tab = $('#tab-badge');
  tab.hidden = n === 0;
  tab.textContent = n > 99 ? '99+' : String(n);
  try {
    if (n > 0) navigator.setAppBadge?.(n);
    else navigator.clearAppBadge?.();
  } catch { /* badge ikon butuh izin notifikasi di iOS */ }
}

function addToLibrary(manga, chapters) {
  const latest = chapters?.[0];
  state.library[manga.id] = {
    id: manga.id,
    title: mangaTitle(manga),
    cover: coverUrl(manga),
    addedAt: Date.now(),
    lastSeenAt: Date.now(),
    lastUploadedChapterId: manga.attributes.latestUploadedChapter || null,
    alId: manga.attributes.links?.al || null,
    latestAt: latest?.readableAt || 0,
    latestNum: latest?.num ?? null,
    newCount: 0,
  };
  save();
}

let checking = false;

function setCheckStatus(text) {
  const el = $('#check-status');
  if (el) el.textContent = text;
}

const isAlEntry = (e) => e.kind === 'al';

async function checkUpdates({ force = false } = {}) {
  const all = Object.values(state.library);
  const ids = all.filter((e) => !isAlEntry(e)).map((e) => e.id);       // judul MangaDex
  const tracked = all.filter((e) => isAlEntry(e) && e.muId);          // judul resmi via MangaUpdates
  if (checking || (!ids.length && !tracked.length)) return;
  const intervalMs = state.settings.autoCheckMinutes * 60 * 1000;
  if (!force && Date.now() - state.lastCheckAt < intervalMs) return;

  checking = true;
  setCheckStatus('Mengecek update…');
  try {
    // 1) Satu request per 100 judul: lihat chapter terbaru tiap manga.
    const changed = new Map(); // id -> latestUploadedChapter
    for (let i = 0; i < ids.length; i += 100) {
      const d = await api('/manga', {
        ids: ids.slice(i, i + 100),
        limit: 100,
        contentRating: ALL_RATINGS,
        includes: ['cover_art'],
      });
      for (const m of d.data) {
        const e = state.library[m.id];
        if (!e) continue;
        e.title = mangaTitle(m);
        e.cover = coverUrl(m) || e.cover;
        const latest = m.attributes.latestUploadedChapter;
        if (latest && latest !== e.lastUploadedChapterId) changed.set(m.id, latest);
      }
    }

    // 2) Hanya manga yang berubah yang dicek detail chapternya.
    let i = 0;
    for (const [id, latestId] of changed) {
      i++;
      setCheckStatus(`Mengecek ${i}/${changed.size}…`);
      const e = state.library[id];
      const d = await api(`/manga/${id}/feed`, {
        limit: 30,
        translatedLanguage: state.settings.langs,
        order: { readableAt: 'desc' },
        contentRating: ALL_RATINGS,
      });
      const now = Date.now();
      const items = d.data.map(normChapter).filter((c) => c.readableAt <= now);
      const fresh = items.filter((c) => c.readableAt > e.lastSeenAt && !state.read[c.id]);
      e.newCount = new Set(fresh.map((c) => c.num ?? c.id)).size;
      if (items[0]) {
        e.latestAt = items[0].readableAt;
        e.latestNum = items[0].num;
      }
      e.lastUploadedChapterId = latestId;
    }

    // 3) Judul yang hanya ada di platform resmi: cek chapter terbaru di MangaUpdates.
    let j = 0;
    for (const e of tracked) {
      j++;
      setCheckStatus(`Mengecek judul resmi ${j}/${tracked.length}…`);
      try {
        const mu = await muSeries(e.muId);
        const latest = Number(mu.latest_chapter) || 0;
        const seen = Number(e.maxSeenNum) || 0;
        if (latest > seen) {
          e.newCount = seen ? Math.max(1, Math.round(latest - seen)) : 0;
          if (!seen) e.maxSeenNum = latest;
        }
        if (latest) e.latestNum = latest;
        if (mu.last_updated?.timestamp) e.latestAt = mu.last_updated.timestamp * 1000;
      } catch { /* lewati judul ini, coba lagi nanti */ }
      await sleep(300);
    }

    state.lastCheckAt = Date.now();
    save();
    updateBadges();
    checking = false;
    if (currentRoute === 'library') renderLibrary();
    const n = totalNew();
    setCheckStatus(n ? `${n} chapter baru` : 'Semua sudah terbaru');
  } catch (err) {
    checking = false;
    setCheckStatus('Gagal cek update: ' + err.message);
  } finally {
    checking = false;
  }
}

function isIOS() {
  return /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function isStandalone() {
  return navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
}

function renderLibrary() {
  const entries = Object.values(state.library).sort(
    (a, b) => (b.newCount > 0) - (a.newCount > 0) || (b.latestAt || 0) - (a.latestAt || 0) || b.addedAt - a.addedAt
  );

  const hint =
    isIOS() && !isStandalone() && !state.installHintDismissed
      ? `<div class="hint">
          <div><b>Pasang di iPhone:</b> ketuk tombol <b>Bagikan</b> di Safari, lalu pilih <b>Tambah ke Layar Utama</b>.</div>
          <button class="link" id="hint-close">Tutup</button>
        </div>`
      : '';

  const status = checking
    ? 'Mengecek update…'
    : state.lastCheckAt
      ? `Dicek ${timeAgo(state.lastCheckAt)}`
      : 'Belum pernah dicek';

  view.innerHTML = `
    <header class="topbar"><h1>Pustaka</h1>
      <button class="btn small" id="btn-check" ${entries.length ? '' : 'disabled'}>Cek update</button>
    </header>
    ${hint}
    ${entries.length ? `<p class="muted pad" id="check-status">${esc(status)}</p>` : ''}
    ${
      entries.length
        ? `<div class="grid">${entries
            .map((e) => {
              if (isAlEntry(e)) {
                return mangaCard({
                  id: e.id,
                  href: `#/title/${e.alId}`,
                  title: e.title,
                  cover: e.cover,
                  badge: e.newCount ? `${e.newCount} baru` : '',
                  sub: e.latestNum != null ? `Resmi · Ch. ${e.latestNum}` : 'Baca resmi',
                });
              }
              const lr = state.lastRead[e.id];
              return mangaCard({
                id: e.id,
                title: e.title,
                cover: e.cover,
                badge: e.newCount ? `${e.newCount} baru` : '',
                sub: lr ? `Terakhir: Ch. ${lr.num ?? '?'}` : e.latestNum != null ? `Terbaru: Ch. ${e.latestNum}` : '',
              });
            })
            .join('')}</div>`
        : `<div class="empty">
            <p>Belum ada manga di pustaka.</p>
            <p class="muted">Buka tab <b>Cari</b>, pilih judul, lalu ketuk <b>Ikuti</b>. Chapter baru akan dicek otomatis.</p>
            <a class="btn" href="#/search">Cari manga</a>
          </div>`
    }`;

  $('#btn-check')?.addEventListener('click', () => checkUpdates({ force: true }));
  $('#hint-close')?.addEventListener('click', () => {
    state.installHintDismissed = true;
    save();
    renderLibrary();
  });
}

/* =========================================================
   Cari
   ========================================================= */
// Katalog dari AniList (hampir semua judul), plus tab "Bisa dibaca" dari MangaDex.
const searchState = { q: '', mode: 'popular', type: 'all', items: [], page: 0, hasMore: false, loading: false, error: null, seq: 0 };

// Filter jenis: AniList pakai negara asal, MangaDex pakai bahasa asli
const TYPES = {
  all: { label: 'Semua' },
  manga: { label: 'Manga', country: 'JP', md: ['ja'] },
  manhwa: { label: 'Manhwa', country: 'KR', md: ['ko'] },
  manhua: { label: 'Manhua', country: 'CN', md: ['zh', 'zh-hk'] },
};
const mdKind = (m) => ({ ko: 'Manhwa', zh: 'Manhua', 'zh-hk': 'Manhua', ja: 'Manga' })[m.attributes.originalLanguage] || '';

const isFollowedAl = (alId) =>
  !!state.library['al:' + alId] || Object.values(state.library).some((e) => String(e.alId) === String(alId));

const alCardData = (m) => ({
  id: m.id,
  href: `#/title/${m.id}`,
  title: alTitle(m),
  cover: m.coverImage?.large || '',
  badge: isFollowedAl(m.id) ? 'Diikuti' : '',
  sub: [alKind(m), AL_STATUS[m.status]].filter(Boolean).join(' · '),
});

const mdCardData = (m) => ({
  id: m.id,
  href: `#/manga/${m.id}`,
  title: mangaTitle(m),
  cover: coverUrl(m),
  badge: state.library[m.id] ? 'Diikuti' : '',
  sub: [mdKind(m), STATUS_LABEL[m.attributes.status]].filter(Boolean).join(' · '),
});

async function loadSearch(reset) {
  if (!reset && searchState.loading) return;
  const seq = ++searchState.seq;
  if (reset) {
    searchState.items = [];
    searchState.page = 0;
    searchState.hasMore = false;
  }
  searchState.loading = true;
  searchState.error = null;
  renderSearchResults();
  try {
    let items, hasMore;
    if (!searchState.q && searchState.mode === 'readable') {
      const d = await api('/manga', {
        limit: 24,
        offset: searchState.page * 24,
        includes: ['cover_art'],
        contentRating: state.settings.ratings,
        availableTranslatedLanguage: state.settings.langs,
        originalLanguage: TYPES[searchState.type].md,
        order: { latestUploadedChapter: 'desc' },
      });
      items = d.data.map(mdCardData);
      hasMore = (searchState.page + 1) * 24 < Math.min(d.total, 9900);
    } else {
      const sort = searchState.q ? ['SEARCH_MATCH'] : searchState.mode === 'trending' ? ['TRENDING_DESC'] : ['POPULARITY_DESC'];
      const d = await anilist(Q_SEARCH, {
        search: searchState.q || undefined,
        page: searchState.page + 1,
        sort,
        country: TYPES[searchState.type].country,
      });
      items = d.Page.media.map(alCardData);
      hasMore = d.Page.pageInfo.hasNextPage;
    }
    if (seq !== searchState.seq) return; // sudah ada pencarian yang lebih baru
    searchState.items.push(...items);
    searchState.hasMore = hasMore;
    searchState.page += 1;
  } catch (err) {
    if (seq !== searchState.seq) return;
    searchState.error = err;
  } finally {
    if (seq === searchState.seq) {
      searchState.loading = false;
      renderSearchResults();
    }
  }
}

function renderSearchResults() {
  const box = $('#search-results');
  if (!box) return;
  const s = searchState;
  const cards = s.items.map(mangaCard).join('');
  const more = !s.loading && !s.error && s.hasMore ? `<button class="btn wide" id="btn-more">Muat lagi</button>` : '';
  box.innerHTML = `
    ${cards ? `<div class="grid">${cards}</div>` : ''}
    ${s.loading ? '<div class="spinner"></div>' : ''}
    ${s.error ? `<div class="empty"><p>Gagal: ${esc(s.error.message)}</p><button class="btn" id="btn-retry">Coba lagi</button></div>` : ''}
    ${!s.loading && !s.error && !s.items.length ? '<div class="empty"><p>Tidak ada hasil.</p></div>' : ''}
    ${more}`;
  $('#btn-more')?.addEventListener('click', () => loadSearch(false));
  $('#btn-retry')?.addEventListener('click', () => loadSearch(true));
}

function renderSearch() {
  const modes = [
    ['popular', 'Populer'],
    ['trending', 'Trending'],
    ['readable', 'Bisa dibaca'],
  ];
  view.innerHTML = `
    <header class="topbar"><h1>Cari</h1></header>
    <div class="pad">
      <input id="q" class="search" type="search" placeholder="Judul manga, manhwa, manhua…" enterkeyhint="search"
        autocomplete="off" autocorrect="off" autocapitalize="off" value="${esc(searchState.q)}">
      <div class="segment" id="seg" ${searchState.q ? 'hidden' : ''}>
        ${modes.map(([v, l]) => `<button data-mode="${v}" class="${searchState.mode === v ? 'on' : ''}">${l}</button>`).join('')}
      </div>
      <div class="chips" id="types">
        ${Object.entries(TYPES).map(([v, t]) => `<button data-type="${v}" class="${searchState.type === v ? 'on' : ''}">${t.label}</button>`).join('')}
      </div>
      <p class="muted search-note" id="search-note">${
        !searchState.q && searchState.mode === 'readable'
          ? 'Judul yang chapternya bisa dibaca langsung di app (MangaDex), urut dari yang baru update.'
          : 'Katalog lengkap dari AniList. Buka judul untuk melihat apakah bisa dibaca di app atau di platform resmi.'
      }</p>
    </div>
    <div id="search-results"></div>`;

  const input = $('#q');
  let timer;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = input.value.trim();
      if (q === searchState.q) return;
      searchState.q = q;
      $('#seg').hidden = !!q;
      loadSearch(true);
    }, 500);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
  });
  $('#seg').addEventListener('click', (e) => {
    const mode = e.target.dataset?.mode;
    if (!mode || mode === searchState.mode) return;
    searchState.mode = mode;
    [...$('#seg').children].forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    $('#search-note').textContent =
      mode === 'readable'
        ? 'Judul yang chapternya bisa dibaca langsung di app (MangaDex), urut dari yang baru update.'
        : 'Katalog lengkap dari AniList. Buka judul untuk melihat apakah bisa dibaca di app atau di platform resmi.';
    loadSearch(true);
  });

  $('#types').addEventListener('click', (e) => {
    const type = e.target.dataset?.type;
    if (!type || type === searchState.type) return;
    searchState.type = type;
    [...$('#types').children].forEach((b) => b.classList.toggle('on', b.dataset.type === type));
    loadSearch(true);
  });

  if (searchState.items.length || searchState.loading) renderSearchResults();
  else loadSearch(true);
}

/* =========================================================
   Halaman judul (AniList): bisa dibaca di app → langsung ke halaman MangaDex;
   kalau tidak → info judul, tautan baca resmi, dan info chapter terbaru.
   ========================================================= */
async function renderTitle(alId, token) {
  view.innerHTML = `<header class="topbar"><button class="back" data-back>‹ Kembali</button></header>
    <div class="spinner"></div><p class="muted center" id="title-status">Mencari judul…</p>`;
  const status = (t) => { const el = $('#title-status'); if (el) el.textContent = t; };

  let al;
  try {
    al = (await anilist(Q_TITLE, { id: Number(alId) })).Media;
  } catch (err) {
    if (token !== renderToken) return;
    view.innerHTML = `<header class="topbar"><button class="back" data-back>‹ Kembali</button></header>` + errorBox(err, `#/title/${alId}`);
    return;
  }
  if (token !== renderToken) return;

  // Cek apakah chapternya bisa dibaca di app (MangaDex)
  status('Mengecek ketersediaan chapter…');
  let md = null;
  let readable = 0;
  try {
    md = await findMangaDexMatch(al);
    if (md) readable = await countReadable(md.id);
  } catch { /* MangaDex tidak terjangkau: tampilkan info resmi saja */ }
  if (token !== renderToken) return;
  if (md && readable > 0) {
    replaceRoute(`#/manga/${md.id}`);
    return;
  }

  // Info chapter terbaru dari MangaUpdates (untuk judul yang masih berjalan)
  const muId = md ? muIdFromLinks(md.attributes.links) : null;
  let mu = null;
  if (muId) {
    status('Mengambil info rilis…');
    try { mu = await muSeries(muId); } catch { /* opsional */ }
  }
  if (token !== renderToken) return;

  const ongoing = al.status === 'RELEASING' || al.status === 'HIATUS';
  const muLatest = Number(mu?.latest_chapter) || null;
  const key = 'al:' + al.id;
  const entry = state.library[key];
  if (entry) {
    entry.newCount = 0;
    entry.title = alTitle(al);
    entry.cover = al.coverImage?.large || entry.cover;
    entry.muId = muId || entry.muId;
    if (muLatest) {
      entry.latestNum = muLatest;
      entry.maxSeenNum = Math.max(Number(entry.maxSeenNum) || 0, muLatest);
    }
    save();
    updateBadges();
  }

  const authors = [...new Set((al.staff?.edges || []).map((e) => e.node?.name?.full).filter(Boolean))];
  const links = officialLinks(al.externalLinks);
  const desc = stripHtml(al.description);
  const meta = [alKind(al), AL_STATUS[al.status], al.startDate?.year].filter(Boolean).join(' · ');
  const size = [al.chapters ? `${al.chapters} chapter` : '', al.volumes ? `${al.volumes} volume` : ''].filter(Boolean).join(' · ');
  const reason = md
    ? 'Judul ini berlisensi resmi, jadi chapternya tidak tersedia di MangaDex.'
    : 'Judul ini tidak ada di MangaDex.';

  view.innerHTML = `
    <header class="topbar"><button class="back" data-back>‹ Kembali</button></header>
    <section class="hero">
      <div class="hero-cover">${al.coverImage?.extraLarge || al.coverImage?.large ? `<img src="${esc(al.coverImage.extraLarge || al.coverImage.large)}" alt="">` : ''}</div>
      <div class="hero-info">
        <h2>${esc(alTitle(al))}</h2>
        ${al.title?.native ? `<p class="muted">${esc(al.title.native)}</p>` : ''}
        ${authors.length ? `<p class="muted">${esc(authors.join(', '))}</p>` : ''}
        <p class="muted">${esc(meta)}</p>
        ${size ? `<p class="muted">${esc(size)}</p>` : ''}
        <div class="hero-actions">
          <button class="btn ${entry ? 'on' : ''}" id="btn-follow">${entry ? '✓ Diikuti' : '+ Ikuti'}</button>
        </div>
      </div>
    </section>
    <div class="notice"><b>Belum bisa dibaca di app.</b> ${esc(reason)} Kamu tetap bisa membacanya di platform resmi di bawah.</div>
    ${ongoing && muLatest ? `<p class="pad latest">Chapter terbaru: <b>Ch. ${esc(muLatest)}</b>${mu.last_updated?.timestamp ? ` <span class="muted">· diperbarui ${esc(timeAgo(mu.last_updated.timestamp * 1000))}</span>` : ''}</p>` : ''}
    <h3 class="pad">Baca resmi</h3>
    <div class="pad">${linksHtml(links)}</div>
    ${al.genres?.length ? `<div class="tags pad">${al.genres.map((g) => `<span class="pill">${esc(g)}</span>`).join('')}</div>` : ''}
    ${desc ? `<p class="desc pad clamp" id="desc">${esc(desc)}</p>` : ''}
    <p class="credit pad">Info judul &amp; tautan resmi dari AniList${mu ? ', info chapter terbaru dari MangaUpdates' : ''}.</p>`;

  $('#desc')?.addEventListener('click', (e) => e.currentTarget.classList.toggle('clamp'));
  $('#btn-follow').addEventListener('click', () => {
    if (state.library[key]) {
      delete state.library[key];
      save();
      toast('Dihapus dari pustaka');
    } else {
      state.library[key] = {
        kind: 'al',
        id: key,
        alId: al.id,
        mdId: md?.id || null,
        muId,
        title: alTitle(al),
        cover: al.coverImage?.large || '',
        addedAt: Date.now(),
        lastSeenAt: Date.now(),
        latestNum: muLatest,
        maxSeenNum: muLatest || 0,
        latestAt: mu?.last_updated?.timestamp ? mu.last_updated.timestamp * 1000 : 0,
        newCount: 0,
      };
      save();
      toast(muId && ongoing ? 'Ditambahkan. Chapter baru akan dicek otomatis.' : 'Ditambahkan ke pustaka');
    }
    updateBadges();
    const on = !!state.library[key];
    const btn = $('#btn-follow');
    btn.classList.toggle('on', on);
    btn.textContent = on ? '✓ Diikuti' : '+ Ikuti';
  });
  restoreScroll();
}

/* =========================================================
   Detail manga
   ========================================================= */
async function renderManga(mangaId, token) {
  view.innerHTML = `<header class="topbar"><button class="back" data-back>‹ Kembali</button></header><div class="spinner"></div>`;

  let manga, chapters;
  try {
    const [m, list] = await Promise.all([
      api(`/manga/${mangaId}`, { includes: ['cover_art', 'author'] }),
      fetchAllChapters(mangaId),
    ]);
    manga = m.data;
    chapters = list;
  } catch (err) {
    if (token !== renderToken) return;
    view.innerHTML = `<header class="topbar"><button class="back" data-back>‹ Kembali</button></header>` + errorBox(err, `#/manga/${mangaId}`);
    return;
  }
  if (token !== renderToken) return;

  // Saat halaman dibuka: tandai update sudah dilihat
  const entry = state.library[mangaId];
  const prevSeen = entry?.lastSeenAt || Date.now();
  if (entry) {
    entry.newCount = 0;
    entry.lastSeenAt = Date.now();
    entry.lastUploadedChapterId = manga.attributes.latestUploadedChapter || entry.lastUploadedChapterId;
    entry.title = mangaTitle(manga);
    entry.cover = coverUrl(manga) || entry.cover;
    if (chapters[0]) {
      entry.latestAt = chapters[0].readableAt;
      entry.latestNum = chapters[0].num;
    }
    save();
    updateBadges();
  }

  const a = manga.attributes;
  const authors = [...new Set(manga.relationships.filter((r) => r.type === 'author').map((r) => r.attributes?.name).filter(Boolean))];
  const tags = (a.tags || []).map((t) => pickLang(t.attributes.name)).slice(0, 8);
  const desc = cleanDescription(pickLang(a.description));

  // Tombol baca: lanjut dari terakhir, atau mulai dari chapter pertama
  const readable = chapters.filter(isReadable);
  let startBtn = '';
  const lr = state.lastRead[mangaId];
  if (lr) {
    const lastCh = chapters.find((c) => c.id === lr.chapterId);
    let target = lastCh;
    if (lastCh && state.read[lastCh.id]) target = neighbors(chapters, lastCh).next || lastCh;
    if (target) startBtn = `<a class="btn primary" href="#/read/${target.id}">Lanjut ${esc(chapterLabel(target))}</a>`;
  }
  if (!startBtn && readable.length) {
    const first = [...readable].sort((x, y) => numVal(x.num) - numVal(y.num) || langRank(x.lang) - langRank(y.lang))[0];
    startBtn = `<a class="btn primary" href="#/read/${first.id}">Mulai ${esc(chapterLabel(first))}</a>`;
  }

  const rows = chapters
    .map((c) => {
      const isNew = entry && c.readableAt > prevSeen && !state.read[c.id];
      const groupNames = c.groups.map((g) => g.name).join(', ') || 'Tanpa grup';
      const href = c.external ? esc(c.external) : `#/read/${c.id}`;
      const attrs = c.external ? 'target="_blank" rel="noopener"' : '';
      return `<a class="ch ${state.read[c.id] ? 'read' : ''}" href="${href}" ${attrs}>
        <div class="ch-main">
          <span class="ch-num">${esc(chapterLabel(c))}</span>
          ${c.title ? `<span class="ch-title">${esc(c.title)}</span>` : ''}
          ${isNew ? '<span class="pill new">BARU</span>' : ''}
        </div>
        <div class="ch-meta">
          <span class="pill">${esc(LANG_LABEL[c.lang] || c.lang)}</span>
          <span>${esc(groupNames)}</span> · <span>${esc(timeAgo(c.readableAt))}</span>
          ${c.external ? ' · <span class="ext">Situs resmi ↗</span>' : ''}
        </div>
      </a>`;
    })
    .join('');

  view.innerHTML = `
    <header class="topbar"><button class="back" data-back>‹ Kembali</button></header>
    <section class="hero">
      <div class="hero-cover">${coverUrl(manga, 512) ? `<img src="${esc(coverUrl(manga, 512))}" alt="">` : ''}</div>
      <div class="hero-info">
        <h2>${esc(mangaTitle(manga))}</h2>
        ${authors.length ? `<p class="muted">${esc(authors.join(', '))}</p>` : ''}
        <p class="muted">${esc([STATUS_LABEL[a.status], a.year].filter(Boolean).join(' · '))}</p>
        <div class="hero-actions">
          <button class="btn ${entry ? 'on' : ''}" id="btn-follow">${entry ? '✓ Diikuti' : '+ Ikuti'}</button>
          ${startBtn}
        </div>
      </div>
    </section>
    ${tags.length ? `<div class="tags pad">${tags.map((t) => `<span class="pill">${esc(t)}</span>`).join('')}</div>` : ''}
    ${desc ? `<p class="desc pad clamp" id="desc">${esc(desc)}</p>` : ''}
    ${a.links?.al || a.links?.engtl || a.links?.raw
      ? `<details class="official" id="official"><summary>Baca versi resmi</summary><div class="pad" id="olinks"><div class="spinner small"></div></div></details>`
      : ''}
    <h3 class="pad">${chapters.length} chapter <span class="muted">(${esc(state.settings.langs.map((l) => LANG_LABEL[l] || l).join(', '))})</span></h3>
    ${chapters.length ? `<div class="chlist">${rows}</div>` : '<div class="empty"><p>Belum ada chapter di bahasa yang dipilih. Ubah bahasa di Pengaturan.</p></div>'}
    <p class="credit pad">Data &amp; gambar dari MangaDex. Terjemahan oleh masing-masing grup scanlation yang tercantum.</p>`;

  $('#desc')?.addEventListener('click', (e) => e.currentTarget.classList.toggle('clamp'));
  $('#official')?.addEventListener('toggle', async (e) => {
    const box = $('#olinks');
    if (!e.currentTarget.open || box.dataset.loaded) return;
    box.dataset.loaded = '1';
    let links = [];
    if (a.links?.al) {
      try {
        links = officialLinks((await anilist(Q_LINKS, { id: Number(a.links.al) })).Media?.externalLinks);
      } catch { /* pakai tautan dari MangaDex */ }
    }
    if (!links.length) links = officialLinks(mangaDexOfficialLinks(a.links));
    box.innerHTML = linksHtml(links);
  });
  $('#btn-follow').addEventListener('click', () => {
    if (state.library[mangaId]) {
      delete state.library[mangaId];
      save();
      toast('Dihapus dari pustaka');
    } else {
      addToLibrary(manga, chapters);
      toast('Ditambahkan ke pustaka');
    }
    updateBadges();
    const btn = $('#btn-follow');
    const on = !!state.library[mangaId];
    btn.classList.toggle('on', on);
    btn.textContent = on ? '✓ Diikuti' : '+ Ikuti';
  });
  restoreScroll();
}

/* =========================================================
   Reader
   ========================================================= */
async function renderReader(chapterId, token) {
  document.body.classList.add('reading');
  view.innerHTML = `<div class="reader"><div class="spinner"></div></div>`;

  let chapter, atHome;
  try {
    const c = await api(`/chapter/${chapterId}`, { includes: ['scanlation_group', 'manga'] });
    chapter = normChapter(c.data);
    if (!chapter.external) atHome = await api(`/at-home/server/${chapterId}`);
  } catch (err) {
    if (token !== renderToken) return;
    view.innerHTML = `<div class="reader-msg">${errorBox(err, `#/read/${chapterId}`)}<a class="btn" href="#/library">Ke Pustaka</a></div>`;
    return;
  }
  if (token !== renderToken) return;

  const mangaId = chapter.mangaId;
  const groupNames = chapter.groups.map((g) => g.name).join(', ') || 'Tanpa grup';

  if (chapter.external) {
    view.innerHTML = `<div class="reader-msg">
      <p>Chapter ini hanya tersedia di situs resmi penerbit.</p>
      <a class="btn primary" href="${esc(chapter.external)}" target="_blank" rel="noopener">Buka situs resmi ↗</a>
      <button class="btn" data-back="#/manga/${mangaId}">Kembali</button></div>`;
    return;
  }

  const quality = state.settings.dataSaver ? 'data-saver' : 'data';
  const buildUrls = (ah) => {
    const files = state.settings.dataSaver ? ah.chapter.dataSaver : ah.chapter.data;
    return files.map((f) => proxied(`${ah.baseUrl}/${quality}/${ah.chapter.hash}/${f}`));
  };
  let urls = buildUrls(atHome);

  // Jika server gambar MangaDex@Home gagal, minta server baru sekali.
  let refreshing = null;
  const refreshUrls = () => {
    refreshing ||= api(`/at-home/server/${chapterId}`).then((ah) => (urls = buildUrls(ah)));
    return refreshing;
  };

  // Simpan progres
  state.lastRead[mangaId] = { chapterId, num: chapter.num, at: Date.now() };
  save();
  const markRead = () => {
    if (state.read[chapterId]) return;
    state.read[chapterId] = Date.now();
    save();
  };

  // Otomatis: manhwa/manhua (gambar memanjang) → gulir vertikal, manga Jepang → per halaman kanan→kiri
  let mode = state.settings.readerMode;
  if (mode === 'auto') mode = ['ko', 'zh', 'zh-hk'].includes(chapter.originalLanguage) ? 'vertical' : 'rtl';
  const title = `${chapterLabel(chapter)}${chapter.title ? ' — ' + chapter.title : ''}`;

  view.innerHTML = `
    <div class="reader mode-${mode}" id="reader">
      <header class="rbar top">
        <button class="back" data-back="#/manga/${mangaId}" aria-label="Kembali">‹</button>
        <div class="rtitle"><b>${esc(chapter.mangaTitle)}</b><span>${esc(title)} · ${esc(groupNames)}</span></div>
        <button class="rbtn" id="btn-mode" aria-label="Ganti mode baca">${modeIcon(mode)}</button>
      </header>
      <div class="rcredit">Scanlation: ${esc(groupNames)} · Sumber: MangaDex</div>
      <div class="pages" id="pages"></div>
      <div class="rend" id="rend">
        <button class="link" id="rend-back">‹ Halaman terakhir</button>
        <p>Selesai ${esc(chapterLabel(chapter))}</p>
        <div class="rend-actions" id="rend-actions"><div class="spinner small"></div></div>
        <p class="credit">Terjemahan: ${esc(groupNames)}. Data &amp; gambar dari MangaDex.</p>
      </div>
      <footer class="rbar bottom">
        <button class="rbtn" id="btn-prev" disabled>‹ Seb.</button>
        <span id="pageind">1 / ${urls.length}</span>
        <button class="rbtn" id="btn-next" disabled>Ber. ›</button>
      </footer>
    </div>`;

  const reader = $('#reader');
  const pagesEl = $('#pages');
  const pageInd = $('#pageind');
  const toggleUI = () => reader.classList.toggle('ui-hidden');

  // Chapter sebelum/sesudah (pakai cache dari halaman detail kalau ada)
  let nb = { next: null, prev: null };
  const goTo = (c) => c && replaceRoute(`#/read/${c.id}`);
  (async () => {
    try {
      const list = chapterCache.get(mangaId) || (await fetchAllChapters(mangaId));
      if (token !== renderToken) return;
      const self = list.find((c) => c.id === chapterId) || chapter;
      nb = neighbors(list, self);
    } catch { /* navigasi chapter tidak tersedia */ }
    if (token !== renderToken) return;
    $('#btn-prev').disabled = !nb.prev;
    $('#btn-next').disabled = !nb.next;
    $('#rend-actions').innerHTML = `
      ${nb.next ? `<button class="btn primary" id="end-next">Lanjut ${esc(chapterLabel(nb.next))} ›</button>` : '<p class="muted">Ini chapter terbaru.</p>'}
      <button class="btn" data-back="#/manga/${mangaId}">Daftar chapter</button>`;
    $('#end-next')?.addEventListener('click', () => {
      markRead();
      goTo(nb.next);
    });
  })();
  $('#btn-prev').addEventListener('click', () => goTo(nb.prev));
  $('#btn-next').addEventListener('click', () => {
    markRead();
    goTo(nb.next);
  });

  const handleImgError = async (img, i) => {
    if (img.dataset.retry) {
      img.replaceWith(Object.assign(document.createElement('button'), {
        className: 'img-fail',
        textContent: `Halaman ${i + 1} gagal dimuat — ketuk untuk coba lagi`,
        onclick: () => location.reload(),
      }));
      return;
    }
    img.dataset.retry = '1';
    try {
      await refreshUrls();
      img.src = urls[i];
    } catch {
      img.dataset.retry = '1';
    }
  };

  let cleanup = () => {};

  function setupVertical() {
    pagesEl.innerHTML = urls
      .map((u, i) => `<img src="${esc(u)}" data-i="${i}" alt="Halaman ${i + 1}" ${i > 2 ? 'loading="lazy"' : ''} decoding="async">`)
      .join('');
    pagesEl.querySelectorAll('img').forEach((img) => {
      img.addEventListener('load', () => img.classList.add('loaded'));
      img.addEventListener('error', () => handleImgError(img, Number(img.dataset.i)));
    });
    pagesEl.onclick = toggleUI;
    const io = new IntersectionObserver(
      (items) => {
        for (const it of items) {
          if (!it.isIntersecting) continue;
          const i = Number(it.target.dataset.i);
          pageInd.textContent = `${i + 1} / ${urls.length}`;
          if (i === urls.length - 1) markRead();
        }
      },
      // Garis tengah layar: tetap akurat untuk gambar manhwa yang sangat panjang
      { rootMargin: '-50% 0px -50% 0px', threshold: 0 }
    );
    pagesEl.querySelectorAll('img').forEach((img) => io.observe(img));
    cleanup = () => io.disconnect();
  }

  function setupPaged(dir) {
    let page = 0;
    const rend = $('#rend');
    pagesEl.innerHTML = `<img class="paged" id="pimg" alt="">`;
    const img = $('#pimg');
    img.addEventListener('error', () => handleImgError(img, page));
    const show = (i) => {
      page = Math.max(0, Math.min(i, urls.length));
      if (page === urls.length) {
        // Layar akhir chapter
        img.hidden = true;
        rend.classList.add('show');
        pageInd.textContent = 'Selesai';
        markRead();
        return;
      }
      rend.classList.remove('show');
      img.hidden = false;
      delete img.dataset.retry;
      img.src = urls[page];
      pageInd.textContent = `${page + 1} / ${urls.length}`;
      for (const k of [1, 2]) if (urls[page + k]) new Image().src = urls[page + k];
      if (page === urls.length - 1) markRead();
    };
    const forward = () => show(page + 1);
    const backward = () => show(page - 1);

    let x0 = null;
    let swiped = false;
    const onStart = (e) => { x0 = e.touches[0].clientX; swiped = false; };
    const onEnd = (e) => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0;
      x0 = null;
      if (Math.abs(dx) < 50) return;
      swiped = true;
      // Kanan-ke-kiri: geser jari ke kanan = halaman berikutnya
      if ((dx > 0) === (dir === 'rtl')) forward();
      else backward();
    };
    const onClick = (e) => {
      if (swiped) { swiped = false; return; }
      if (rend.classList.contains('show')) return;
      const x = e.clientX / window.innerWidth;
      if (x < 0.33) (dir === 'rtl' ? forward : backward)();
      else if (x > 0.67) (dir === 'rtl' ? backward : forward)();
      else toggleUI();
    };
    pagesEl.addEventListener('touchstart', onStart, { passive: true });
    pagesEl.addEventListener('touchend', onEnd);
    pagesEl.addEventListener('click', onClick);
    $('#rend-back').onclick = () => show(urls.length - 1);
    show(0);
    cleanup = () => {
      pagesEl.removeEventListener('touchstart', onStart);
      pagesEl.removeEventListener('touchend', onEnd);
      pagesEl.removeEventListener('click', onClick);
      rend.classList.remove('show');
    };
  }

  function setup() {
    cleanup();
    pagesEl.onclick = null;
    reader.className = `reader mode-${mode}`;
    $('#btn-mode').innerHTML = modeIcon(mode);
    window.scrollTo(0, 0);
    if (mode === 'vertical') setupVertical();
    else setupPaged(mode);
  }

  $('#btn-mode').addEventListener('click', () => {
    const order = ['vertical', 'rtl', 'ltr'];
    mode = order[(order.indexOf(mode) + 1) % order.length];
    // Mode Otomatis tetap dipertahankan; pergantian di sini hanya untuk chapter ini
    if (state.settings.readerMode !== 'auto') {
      state.settings.readerMode = mode;
      save();
    }
    toast({ vertical: 'Mode: gulir vertikal', rtl: 'Mode: per halaman, kanan→kiri', ltr: 'Mode: per halaman, kiri→kanan' }[mode]);
    setup();
  });

  setup();
}

function modeIcon(mode) {
  return { vertical: '↕︎', rtl: '←', ltr: '→' }[mode] || '↕︎';
}

/* =========================================================
   Pengaturan & backup
   ========================================================= */
function renderSettings() {
  const s = state.settings;
  const langOpts = [
    ['id', 'Indonesia'],
    ['en', 'English'],
  ];
  const ratingOpts = [
    ['safe', 'Aman'],
    ['suggestive', 'Sugestif'],
    ['erotica', 'Erotis'],
  ];
  view.innerHTML = `
    <header class="topbar"><h1>Pengaturan</h1></header>
    <section class="group">
      <h3>Bahasa chapter</h3>
      <p class="muted">Urutan pertama diutamakan saat ada chapter ganda.</p>
      ${langOpts.map(([v, l]) => `<label class="row"><span>${l}</span><input type="checkbox" name="lang" value="${v}" ${s.langs.includes(v) ? 'checked' : ''}></label>`).join('')}
      <label class="row"><span>Utamakan</span>
        <select id="langFirst">${langOpts.map(([v, l]) => `<option value="${v}" ${s.langs[0] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </label>
    </section>
    <section class="group">
      <h3>Konten di pencarian</h3>
      ${ratingOpts.map(([v, l]) => `<label class="row"><span>${l}</span><input type="checkbox" name="rating" value="${v}" ${s.ratings.includes(v) ? 'checked' : ''}></label>`).join('')}
    </section>
    <section class="group">
      <h3>Membaca</h3>
      <label class="row"><span>Mode default</span>
        <select id="readerMode">
          <option value="auto" ${s.readerMode === 'auto' ? 'selected' : ''}>Otomatis</option>
          <option value="vertical" ${s.readerMode === 'vertical' ? 'selected' : ''}>Gulir vertikal</option>
          <option value="rtl" ${s.readerMode === 'rtl' ? 'selected' : ''}>Halaman ← (manga)</option>
          <option value="ltr" ${s.readerMode === 'ltr' ? 'selected' : ''}>Halaman →</option>
        </select>
      </label>
      <p class="muted">Otomatis: manhwa &amp; manhua digulir vertikal, manga dibaca per halaman kanan→kiri.</p>
      <label class="row"><span>Hemat data (gambar lebih kecil)</span><input type="checkbox" id="dataSaver" ${s.dataSaver ? 'checked' : ''}></label>
    </section>
    <section class="group">
      <h3>Update otomatis</h3>
      <label class="row"><span>Cek chapter baru tiap</span>
        <select id="autoCheck">
          ${[15, 30, 60, 180].map((m) => `<option value="${m}" ${s.autoCheckMinutes === m ? 'selected' : ''}>${m < 60 ? m + ' menit' : m / 60 + ' jam'}</option>`).join('')}
        </select>
      </label>
      <p class="muted">Pengecekan jalan saat app dibuka atau kembali ke layar. iOS tidak mengizinkan web app berjalan di latar belakang.</p>
      ${'setAppBadge' in navigator && 'Notification' in window
        ? `<button class="btn wide" id="btn-badge">${Notification.permission === 'granted' ? 'Angka di ikon app aktif ✓' : 'Tampilkan jumlah chapter baru di ikon app'}</button>`
        : ''}
    </section>
    <section class="group">
      <h3>Backup</h3>
      <p class="muted">Pustaka & riwayat baca tersimpan di iPhone ini. Simpan backup ke app Files sesekali.</p>
      <button class="btn wide" id="btn-export">Ekspor backup</button>
      <label class="btn wide">Impor backup<input type="file" id="file-import" accept="application/json,.json" hidden></label>
    </section>
    <p class="credit pad">Aplikasi pribadi, tidak berafiliasi dengan MangaDex. Data &amp; gambar dari MangaDex; terjemahan oleh grup scanlation masing-masing.</p>`;

  const persist = (msg) => {
    save();
    chapterCache.clear();
    searchState.items = [];
    if (msg) toast(msg);
  };

  view.querySelectorAll('input[name=lang]').forEach((cb) =>
    cb.addEventListener('change', () => {
      const picked = [...view.querySelectorAll('input[name=lang]:checked')].map((x) => x.value);
      if (!picked.length) {
        cb.checked = true;
        toast('Pilih minimal satu bahasa');
        return;
      }
      const first = $('#langFirst').value;
      s.langs = picked.includes(first) ? [first, ...picked.filter((x) => x !== first)] : picked;
      persist('Bahasa disimpan');
    })
  );
  $('#langFirst').addEventListener('change', (e) => {
    const first = e.target.value;
    if (!s.langs.includes(first)) s.langs.push(first);
    s.langs = [first, ...s.langs.filter((x) => x !== first)];
    view.querySelector(`input[name=lang][value=${first}]`).checked = true;
    persist('Bahasa utama disimpan');
  });
  view.querySelectorAll('input[name=rating]').forEach((cb) =>
    cb.addEventListener('change', () => {
      const picked = [...view.querySelectorAll('input[name=rating]:checked')].map((x) => x.value);
      if (!picked.length) {
        cb.checked = true;
        return;
      }
      s.ratings = picked;
      persist();
    })
  );
  $('#readerMode').addEventListener('change', (e) => { s.readerMode = e.target.value; persist(); });
  $('#dataSaver').addEventListener('change', (e) => { s.dataSaver = e.target.checked; persist(); });
  $('#autoCheck').addEventListener('change', (e) => { s.autoCheckMinutes = Number(e.target.value); persist(); });

  $('#btn-badge')?.addEventListener('click', async () => {
    try {
      const p = await Notification.requestPermission();
      if (p === 'granted') {
        updateBadges();
        toast('Angka di ikon aktif');
        renderSettings();
      } else toast('Izin ditolak. Aktifkan di Pengaturan iPhone → Notifikasi.');
    } catch {
      toast('Fitur ini hanya jalan setelah dipasang ke Layar Utama');
    }
  });

  $('#btn-export').addEventListener('click', exportBackup);
  $('#file-import').addEventListener('change', importBackup);
}

async function exportBackup() {
  const date = new Date().toISOString().slice(0, 10);
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const file = new File([blob], `baca-manga-backup-${date}.json`, { type: 'application/json' });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Backup Baca Manga' });
      return;
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function importBackup(e) {
  const f = e.target.files?.[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!data || typeof data.library !== 'object') throw new Error('format salah');
    state = {
      ...defaultState(),
      ...data,
      settings: { ...defaultSettings(), ...(data.settings || {}) },
    };
    save();
    chapterCache.clear();
    updateBadges();
    toast(`Backup dipulihkan: ${Object.keys(state.library).length} manga`);
    renderSettings();
  } catch (err) {
    toast('File backup tidak valid');
  }
}

/* =========================================================
   Router + navigasi "Kembali"
   Setiap entri riwayat diberi nomor urut (history.state.idx) supaya tombol
   Kembali tahu persis halaman sebelumnya, dan tidak bolak-balik reader <-> manga.
   ========================================================= */
let renderToken = 0;
let currentRoute = '';
let currentHash = '';
let lastListRoute = '#/library'; // asal halaman detail: Pustaka atau Cari
try { lastListRoute = sessionStorage.getItem('bm:list') || lastListRoute; } catch {}
const setListRoute = (h) => {
  lastListRoute = h;
  try { sessionStorage.setItem('bm:list', h); } catch {}
};
const scrollPos = {};

let navIdx = 0;
let replacingNav = false;
let navStarted = false;
let navHashes = [];
try { navHashes = JSON.parse(sessionStorage.getItem('bm:nav') || '[]'); } catch { navHashes = []; }

const normHash = (h) => (!h || h === '#' || h === '#/' ? '#/library' : h);

function trackNav() {
  const st = history.state;
  if (st && typeof st.idx === 'number') {
    navIdx = st.idx; // mundur/maju ke entri yang sudah dikenal
  } else {
    if (!navStarted) {
      navIdx = 0;
      navHashes = [];
    } else if (!replacingNav) {
      navIdx += 1;
    }
    history.replaceState({ idx: navIdx }, '');
  }
  navStarted = true;
  replacingNav = false;
  navHashes[navIdx] = normHash(location.hash);
  navHashes.length = navIdx + 1;
  try { sessionStorage.setItem('bm:nav', JSON.stringify(navHashes)); } catch {}
}

// Ganti halaman tanpa menambah riwayat (dipakai untuk pindah chapter)
function replaceRoute(hash) {
  replacingNav = true;
  location.replace(hash);
}

// Kembali ke halaman induk: pakai riwayat kalau induknya tepat sebelum ini,
// kalau tidak, ganti halaman ini dengan induknya (tidak bisa loop).
function goBack(parent) {
  const target = normHash(parent);
  if (navIdx > 0 && navHashes[navIdx - 1] === target) history.back();
  else replaceRoute(target);
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-back]');
  if (!btn) return;
  e.preventDefault();
  const prev = navHashes[navIdx - 1];
  const listParent = prev === '#/library' || prev === '#/search' ? prev : lastListRoute;
  goBack(btn.dataset.back || listParent);
});

function restoreScroll() {
  const y = scrollPos[location.hash];
  if (y) requestAnimationFrame(() => window.scrollTo(0, y));
}

function router() {
  if (currentHash) scrollPos[currentHash] = window.scrollY;
  trackNav();
  currentHash = location.hash;

  const token = ++renderToken;
  const hash = normHash(location.hash);
  document.body.classList.remove('reading');
  window.scrollTo(0, 0);

  let m;
  if ((m = hash.match(/^#\/manga\/([\w-]+)$/))) {
    currentRoute = 'manga';
    renderManga(m[1], token);
  } else if ((m = hash.match(/^#\/title\/(\d+)$/))) {
    currentRoute = 'title';
    renderTitle(m[1], token);
  } else if ((m = hash.match(/^#\/read\/([\w-]+)$/))) {
    currentRoute = 'read';
    renderReader(m[1], token);
  } else if (hash === '#/search') {
    currentRoute = 'search';
    setListRoute('#/search');
    renderSearch();
    restoreScroll();
  } else if (hash === '#/settings') {
    currentRoute = 'settings';
    renderSettings();
  } else {
    currentRoute = 'library';
    setListRoute('#/library');
    renderLibrary();
    restoreScroll();
  }

  document.querySelectorAll('.tabbar a').forEach((a) => {
    a.classList.toggle('active', a.dataset.tab === currentRoute);
  });
}

window.addEventListener('hashchange', router);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') checkUpdates();
});

/* =========================================================
   Mulai
   ========================================================= */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
navigator.storage?.persist?.().catch(() => {});

updateBadges();
router();
checkUpdates();
