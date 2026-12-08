# Baca Manga — app baca manga pribadi untuk iPhone

Web app (PWA) yang dipasang ke Layar Utama iPhone lewat Safari. Mendukung manga, manhwa, dan manhua. Chapter baru dicek otomatis setiap kali app dibuka.

## Sumber data

| Sumber | Dipakai untuk |
|---|---|
| **AniList** (GraphQL, tanpa key) | Katalog & pencarian hampir semua judul, info judul, tautan ke platform baca resmi |
| **MangaDex** | Chapter yang bisa dibaca langsung di app |
| **MangaUpdates** (hanya GET) | Chapter terbaru untuk judul yang hanya tersedia di platform resmi |

Judul berlisensi resmi (misalnya Tokyo Revengers) chapternya tidak ada di MangaDex. App menampilkan info judul dan tombol **Baca resmi** ke platform penerbit, serta tetap bisa memberi tahu saat ada chapter baru.

Kenapa PWA, bukan app native? Di iOS, app native buatan sendiri butuh Mac + Xcode. Kalau pakai Apple ID gratis, app itu juga harus dipasang ulang tiap 7 hari, kecuali kamu bayar akun Apple Developer. PWA tidak butuh semua itu: cukup buka di Safari lalu pilih **Tambah ke Layar Utama**.

---

## Cara kerja singkat

```
iPhone (PWA)  ──►  Cloudflare Worker (gratis)  ──►  api.mangadex.org
                   • menyajikan file app             uploads.mangadex.org
                   • proxy /api/* dan /img            *.mangadex.network
```

MangaDex dan MangaUpdates tidak mengizinkan browser memanggil API-nya langsung, dan MangaDex menolak gambar yang di-hotlink. Karena itu request ke keduanya lewat Worker kecil di `src/worker.js` (`/api/*`, `/img`, `/mu/series/{id}`). AniList dipanggil langsung dari iPhone (batasnya sekitar 30 request/menit per perangkat).

## Fitur

- **Pustaka**: manga yang kamu ikuti, dengan label "N baru" dan angka di tab.
- **Cek update otomatis**: berjalan saat app dibuka atau kembali ke layar (default tiap 30 menit). Satu request bisa mengecek sampai 100 judul sekaligus, dan hanya judul yang berubah yang dicek lebih detail.
- **Cari**: katalog AniList (Populer, Trending) atau tab **Bisa dibaca** (judul yang chapternya ada di MangaDex), dengan filter **Manga / Manhwa / Manhua**.
- **Halaman judul resmi**: untuk judul yang tidak bisa dibaca di app, tampil info lengkap, chapter terbaru, dan tombol **Baca resmi**.
- **Detail manga**: daftar chapter per bahasa (ID/EN), tanda BARU, tanda sudah dibaca, dan tombol Lanjut/Mulai.
- **Reader**: mode **Otomatis** (manhwa/manhua digulir vertikal, manga per halaman kanan→kiri), atau pilih sendiri: gulir vertikal, kanan→kiri, kiri→kanan. Bisa geser atau ketuk sisi layar. Ada tombol chapter berikutnya dan mode hemat data.
- **Backup**: ekspor/impor pustaka dan riwayat baca ke app Files.
- Kredit MangaDex dan grup scanlation selalu ditampilkan, sesuai aturan pemakaian MangaDex.

---

## Pasang (sekali saja, ±10 menit, butuh komputer)

Yang dibutuhkan:
- Komputer (Windows/Mac/Linux) dengan **Node.js 18+**
- Akun **Cloudflare** gratis: https://dash.cloudflare.com/sign-up

Langkah:

1. Ekstrak zip, lalu buka terminal di folder `baca-manga`.
2. Login ke Cloudflare (browser akan terbuka):
   ```bash
   npx wrangler login
   ```
3. Deploy:
   ```bash
   npx wrangler deploy
   ```
   Di akhir proses akan muncul URL seperti `https://baca-manga.namakamu.workers.dev`.

> Pakai Claude Code? Buka folder ini lalu minta: *"deploy proyek ini ke Cloudflare Workers dengan wrangler"*.

### Pasang di iPhone

1. Buka URL tadi di **Safari** (harus Safari).
2. Ketuk tombol **Bagikan** (kotak dengan panah ke atas).
3. Pilih **Tambah ke Layar Utama** → **Tambah**.
4. Buka **Baca Manga** dari ikon di Layar Utama. App akan tampil layar penuh, tanpa bar Safari.

Opsional: buka **Pengaturan → Tampilkan jumlah chapter baru di ikon app** lalu izinkan notifikasi. Setelah itu angka chapter baru muncul di ikon app.

---

## Hal yang perlu diketahui

- **Update dicek saat app dibuka.** iOS tidak mengizinkan web app berjalan di latar belakang, jadi app tidak bisa mengecek sendiri saat tertutup. Lihat "Ide lanjutan" kalau kamu mau notifikasi push.
- **Data tersimpan di iPhone.** Kalau ikon app dihapus dari Layar Utama, pustaka ikut hilang. Ekspor backup sesekali lewat Pengaturan.
- **Kuota gratis Cloudflare**: 100.000 request ke Worker per hari, sedangkan file app sendiri gratis tanpa batas. Satu halaman manga = 1 request, jadi untuk pemakaian pribadi kuota ini sangat cukup.
- **Batas MangaDex**: sekitar 5 request/detik, dan 40/menit untuk endpoint server gambar. App ini sudah membatasi diri ke ±4 request/detik dan otomatis menunggu kalau kena limit (HTTP 429).
- Beberapa chapter (misalnya rilis resmi MANGA Plus) hanya berupa tautan. App akan membuka situs resminya.

## Mengubah & update app

1. Edit file di `public/` (tampilan & logika) atau `src/worker.js` (proxy).
2. Naikkan `VERSION` di `public/sw.js` (misalnya `'v1'` → `'v2'`) supaya iPhone mengambil versi baru.
3. Jalankan `npx wrangler deploy` lagi.
4. Di iPhone, tutup lalu buka app 1–2 kali.

Coba di komputer dulu: `npx wrangler dev`, lalu buka `http://localhost:8787`.

## Struktur file

```
baca-manga/
├── wrangler.toml          konfigurasi Cloudflare
├── src/worker.js          proxy ke MangaDex + penyaji file app
└── public/
    ├── index.html         kerangka app + meta khusus iOS
    ├── app.js             semua logika (pustaka, cari, reader, cek update)
    ├── styles.css         tampilan (dark mode, safe-area iPhone)
    ├── sw.js              service worker (app cepat dibuka, cache sampul)
    ├── manifest.webmanifest
    └── icons/             ikon app (180 untuk iPhone, 192/512)
```

## Troubleshooting

| Masalah | Solusi |
|---|---|
| "Error 429" atau loading lama | Kena batas MangaDex. Tunggu sebentar; app akan mencoba ulang otomatis. |
| Gambar halaman gagal dimuat | Ketuk tombol "coba lagi". App juga otomatis meminta server gambar baru sekali. |
| Tampilan tidak berubah setelah deploy | Pastikan `VERSION` di `sw.js` sudah dinaikkan, lalu buka app 2 kali. |
| Daftar chapter kosong | Judul itu belum punya terjemahan ID/EN. Ubah bahasa di Pengaturan. |

## Ide lanjutan

- **Notifikasi push saat app tertutup**: tambah Cron Trigger di Worker yang mengecek tiap jam lalu mengirim pesan ke bot Telegram (atau Web Push, yang didukung iOS 16.4+ untuk app di Layar Utama).
- **Download offline**: simpan halaman chapter ke Cache Storage.
- **Sinkron antar perangkat**: simpan pustaka di Cloudflare KV.

---

Aplikasi pribadi dan non-komersial, tidak berafiliasi dengan MangaDex. Aturan pemakaian MangaDex: wajib mencantumkan kredit MangaDex dan grup scanlation, tidak boleh ada iklan atau layanan berbayar, dan harus menghormati permintaan penghapusan dari grup.
