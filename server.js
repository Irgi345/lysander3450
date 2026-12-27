/*
  server.js — IRGXYMODS (v2)
  Alight Motion Premium Activation · Portal Multi-Page · Spotify Clone
  ─────────────────────────────────────────────────────────────
  Struktur repo yang dilayani:
    /                   → index.html (portal)
    /html/*.html        → halaman per-menu (ali_motion, spotify, login, dll.)
    /css/*.css          → style.css + ali_motion.css + spotify.css
    /js/*.js            → main.js, downloader.js, spotify.js
    /api/*              → app/api/route.js (Alight Motion + /youtube Spotify)
    /am.js              → root helper (whitelist)
  ─────────────────────────────────────────────────────────────
  Perubahan v2:
    • CORS allowedHeaders ditambah Range, Accept, Accept-Language, Origin
      → mendukung audio streaming seek (206 Partial Content)
    • /healthz melaporkan status sub-router /youtube + file Spotify
    • Komentar penjelas untuk alur audio streaming
  ─────────────────────────────────────────────────────────────
  • Local     : node server.js   → http://localhost:3300
  • Vercel    : module.exports = app
  ─────────────────────────────────────────────────────────────
*/

'use strict';

const express = require('express');
const path    = require('path');
const fs      = require('fs');
const cors    = require('cors');

/* ─────────────────────────────────────────────────────────────
   ENV
   ───────────────────────────────────────────────────────────── */
const PORT      = Number(process.env.PORT) || 3300;
const NODE_ENV  = process.env.NODE_ENV || 'development';
const IS_PROD   = NODE_ENV === 'production';
const IS_VERCEL = Boolean(process.env.VERCEL) || process.env.VERCEL_ENV != null;
const IS_MAIN   = require.main === module;
const IS_LOCAL  = IS_MAIN && !IS_VERCEL;

const CORS_ORIGINS = (process.env.CORS_ORIGIN || '*')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

/* ─────────────────────────────────────────────────────────────
   PATH RESOLVER — cari folder/file di beberapa kandidat lokasi
   (support lokal + Vercel /var/task + /var/task/user)
   ───────────────────────────────────────────────────────────── */
const BASE_CANDIDATES = [
  __dirname,
  process.cwd(),
  '/var/task',
  '/var/task/user',
];

function resolveDir(rel) {
  for (const base of BASE_CANDIDATES) {
    try {
      const p = path.join(base, rel);
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return p;
    } catch (_) {}
  }
  return null;
}

function resolveFile(rel) {
  for (const base of BASE_CANDIDATES) {
    try {
      const p = path.join(base, rel);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (_) {}
  }
  return null;
}

/* ─────────────────────────────────────────────────────────────
   INDEX FILE — urutan prioritas (portal dulu, lalu fallback)
   ───────────────────────────────────────────────────────────── */
const INDEX_CANDIDATES_REL = [
  'index.html',
  path.join('public', 'index-public.html'),
  path.join('html', 'ali_motion.html'),
  path.join('public', 'index.html'),
  path.join('html', 'index.html'),
];

let INDEX_FILE = null;
for (const rel of INDEX_CANDIDATES_REL) {
  const found = resolveFile(rel);
  if (found) { INDEX_FILE = found; break; }
}

/* ─────────────────────────────────────────────────────────────
   APP
   ───────────────────────────────────────────────────────────── */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* ─────────────────────────────────────────────────────────────
   SECURITY HEADERS
   ───────────────────────────────────────────────────────────── */
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

/* ─────────────────────────────────────────────────────────────
   CORS
   CATATAN:
   • Header 'Range' WAJIB diizinkan untuk audio streaming (206).
     <audio src="/api/youtube/audio?id=..."> mengirim Range: bytes=0-
     meskipun browser biasanya no-cors. Untuk dukungan lintas-origin
     (frontend Vercel + backend Railway/VPS), Range harus di-allow.
   • Accept, Accept-Language, Origin, X-Requested-With ditambahkan
     agar preflight standar audio/video tidak ditolak.
   ───────────────────────────────────────────────────────────── */
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (CORS_ORIGINS.includes('*')) return cb(null, true);
    if (CORS_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error('Origin not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'OPTIONS', 'HEAD'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Range',            // ← Spotify: audio seek (206 Partial Content)
    'Accept',
    'Accept-Language',
    'Origin',
    'X-Requested-With',
  ],
  exposedHeaders: [
    'Content-Range',    // ← Spotify: supaya browser tahu total durasi audio
    'Accept-Ranges',
    'Content-Length',
    'Content-Type',
    'ETag',
    'Last-Modified',
  ],
  credentials: false,
  maxAge: 86400,
}));

/* ─────────────────────────────────────────────────────────────
   BODY PARSERS
   ───────────────────────────────────────────────────────────── */
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

/* ─────────────────────────────────────────────────────────────
   HEALTH CHECK — diagnosa cepat kondisi repo saat runtime
   Termasuk status sub-router /youtube + file Spotify (v4).
   ───────────────────────────────────────────────────────────── */
app.get('/healthz', (req, res) => {
  res.json({
    ok: true,
    service: 'irgxymods',
    env: NODE_ENV,
    vercel: IS_VERCEL,
    root: __dirname,
    indexFile: INDEX_FILE,
    indexExists: Boolean(INDEX_FILE),
    dirs: {
      html:    Boolean(resolveDir('html')),
      css:     Boolean(resolveDir('css')),
      js:      Boolean(resolveDir('js')),
      public:  Boolean(resolveDir('public')),
      api:     Boolean(resolveDir(path.join('app', 'api'))),
      lib:     Boolean(resolveDir('lib')),
      data:    Boolean(resolveDir('data')),
      // ── Spotify / YouTube ───────────────────────────────
      youtube: Boolean(resolveDir(path.join('app', 'api', 'youtube'))),
    },
    spotify: {
      html:  Boolean(resolveFile(path.join('html', 'spotify.html'))),
      css:   Boolean(resolveFile(path.join('css', 'spotify.css'))),
      js:    Boolean(resolveFile(path.join('js', 'spotify.js'))),
      route: Boolean(resolveFile(path.join('app', 'api', 'youtube', 'route.js'))),
    },
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

/* ─────────────────────────────────────────────────────────────
   API ROUTER (safe load — tidak crash kalau file belum di-rename)
   Berisi:
     • Alight Motion (status, stats, send-link, verify-link, auto, email)
     • Spotify        (youtube/health, search, stream, audio, lyrics)
   ───────────────────────────────────────────────────────────── */
let apiRoutes;
try {
  apiRoutes = require('./app/api/route');
  if (typeof apiRoutes !== 'function') {
    throw new Error('./app/api/route.js tidak mengekspor Express Router');
  }
} catch (err) {
  console.error('[IRGXYMODS] Gagal load ./app/api/route:', err.message);
  apiRoutes = express.Router();
  apiRoutes.use((req, res) => {
    res.status(500).json({
      success: false,
      message: 'API router gagal dimuat. Cek nama file & path require().',
      detail: IS_PROD ? undefined : err.message,
    });
  });
}
app.use('/api', apiRoutes);

/* ─────────────────────────────────────────────────────────────
   STATIC FILES — whitelist folder (app/, lib/, data/ TIDAK exposed)
   Melayani: css/, js/, html/, public/
   → spotify.html tersedia di /html/spotify.html
   → spotify.css  tersedia di /css/spotify.css
   → spotify.js   tersedia di /js/spotify.js
   ───────────────────────────────────────────────────────────── */
const staticOptions = {
  etag: true,
  lastModified: true,
  index: false,
  extensions: ['html'],
  setHeaders(res, filePath) {
    if (/\.(html?|css|js|mjs|json)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else if (/\.(png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
};

const STATIC_MOUNTS = ['css', 'js', 'html', 'public'];
for (const dir of STATIC_MOUNTS) {
  const resolved = resolveDir(dir);
  if (resolved) {
    app.use('/' + dir, express.static(resolved, staticOptions));
  }
}

/* ─────────────────────────────────────────────────────────────
   ROOT FILE WHITELIST — hanya file yang dipakai browser
   ───────────────────────────────────────────────────────────── */
const ROOT_FILE_WHITELIST = ['am.js'];
for (const filename of ROOT_FILE_WHITELIST) {
  const file = resolveFile(filename);
  if (file) {
    app.get('/' + filename, (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(file);
    });
  }
}

/* ─────────────────────────────────────────────────────────────
   BACKWARD COMPAT — /style.css & /ali_motion.css di root
   (kalau nanti ada yang akses langsung dari root)
   ───────────────────────────────────────────────────────────── */
app.get('/style.css', (req, res, next) => {
  const file = resolveFile(path.join('css', 'style.css'));
  if (!file) return next();
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(file);
});

app.get('/ali_motion.css', (req, res, next) => {
  const file = resolveFile(path.join('css', 'ali_motion.css'))
            || resolveFile('ali_motion.css');
  if (!file) return next();
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(file);
});

/* ─────────────────────────────────────────────────────────────
   SERVE INDEX UNTUK "/" DAN "/index.html"
   ───────────────────────────────────────────────────────────── */
function serveIndex(res, next) {
  if (!INDEX_FILE || !fs.existsSync(INDEX_FILE)) {
    return res.status(500).type('text/plain').send(
      'Halaman utama tidak ditemukan.\n' +
      'Pastikan salah satu file berikut ada di repo:\n' +
      '  - index.html (root)\n' +
      '  - public/index-public.html\n' +
      '  - html/ali_motion.html\n' +
      'dan includeFiles aktif di vercel.json.'
    );
  }
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(INDEX_FILE, err => { if (err) next(err); });
}

app.get(['/', '/index.html', '/index-public.html'], (req, res, next) => {
  serveIndex(res, next);
});

/* ─────────────────────────────────────────────────────────────
   404 HANDLER — JSON untuk /api/*, SPA fallback untuk GET lain
   Catatan: /api/youtube/* yang tak dikenal sudah ditangani
            catch-all 404 di app/api/youtube/route.js (JSON 404),
            jadi request tsb tidak sampai ke handler ini.
   ───────────────────────────────────────────────────────────── */
app.use((req, res) => {
  if (req.path.startsWith('/api/') || req.path === '/api') {
    return res.status(404).json({
      success: false,
      message: `Endpoint tidak ditemukan: ${req.method} ${req.path}`,
    });
  }

  // SPA fallback: GET tanpa ekstensi file → kirim index
  if (req.method === 'GET' && !path.extname(req.path)) {
    return serveIndex(res, () => {
      res.status(404).type('text/plain').send('404 — Not Found');
    });
  }

  return res.status(404).type('text/plain').send('404 — Not Found');
});

/* ─────────────────────────────────────────────────────────────
   GLOBAL ERROR HANDLER
   ───────────────────────────────────────────────────────────── */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  const isApi = req.path.startsWith('/api/') || req.path === '/api';

  console.error('[IRGXYMODS ERROR]', req.method, req.originalUrl, '→', err.message);

  if (res.headersSent) return;

  if (isApi) {
    return res.status(status).json({
      success: false,
      message: IS_PROD ? 'Internal server error' : (err.message || 'Unknown error'),
      ...(IS_PROD ? {} : { stack: err.stack }),
    });
  }

  if (err.code === 'ENOENT') {
    return res.status(500).type('text/plain').send(
      'File statis tidak ditemukan: ' +
      (IS_PROD ? path.basename(err.path || '') : err.path) +
      '. Pastikan folder ter-bundle di Vercel (includeFiles).'
    );
  }

  return res.status(status).type('text/plain').send(
    IS_PROD ? 'Internal server error' : (err.message || 'Unknown error')
  );
});

/* ─────────────────────────────────────────────────────────────
   LOCAL SERVER (hanya jalan saat `node server.js`)
   ───────────────────────────────────────────────────────────── */
if (IS_LOCAL) {
  const server = app.listen(PORT, () => {
    console.log('');
    console.log('  ╔═════════════════════════════════════════════════════╗');
    console.log('  ║   IRGXYMODS · Alight Motion + Spotify Clone         ║');
    console.log('  ╚═════════════════════════════════════════════════════╝');
    console.log('');
    console.log(`  ▸ URL        http://localhost:${PORT}`);
    console.log(`  ▸ ROOT       ${__dirname}`);
    console.log(`  ▸ INDEX      ${INDEX_FILE || '(tidak ditemukan)'}`);
    console.log(`  ▸ ENV        ${NODE_ENV}`);
    console.log(`  ▸ CORS       ${CORS_ORIGINS.join(', ')}`);
    console.log(`  ▸ Spotify    ${resolveFile(path.join('html', 'spotify.html')) ? 'OK' : 'MISSING'}  /html/spotify.html`);
    console.log(`  ▸ API /youtube ${resolveFile(path.join('app', 'api', 'youtube', 'route.js')) ? 'OK' : 'MISSING'}`);
    console.log('');
    console.log(`  ▸ Health     http://localhost:${PORT}/healthz`);
    console.log(`  ▸ YouTube    http://localhost:${PORT}/api/youtube/health`);
    console.log('');
  });

  // Streaming audio bisa berjalan lama — matikan idle timeout
  // (default Node = 0 di versi modern, tapi kita eksplisitkan)
  server.timeout = 0;
  server.requestTimeout = 0;
  server.headersTimeout = 65000;
  server.keepAliveTimeout = 65000;

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[FATAL] Port ${PORT} dipakai proses lain. Coba: PORT=3400 node server.js`);
    } else {
      console.error('[FATAL]', err);
    }
    process.exit(1);
  });

  const shutdown = sig => {
    console.log(`\n[${sig}] shutting down…`);
    server.close(() => {
      console.log('✓ server closed');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/* ─────────────────────────────────────────────────────────────
   EXPORT UNTUK VERCEL
   ───────────────────────────────────────────────────────────── */
module.exports = app;
module.exports.app = app;
module.exports.handler = app;