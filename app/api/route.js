/* ================================================================
   IRGXYMODS — MAIN API ROUTER (v3.2-spotify-v6.2)
   Path  : app/api/route.js
   Mount : server.js → app.use('/api', require('./app/api/route'))

   ────────────────────────────────────────────────────────────────
   ALIGHT MOTION (kontrak STRICT — VERBATIM v2.3):
     6 require langsung + 6 router.use — TIDAK DISENTUH.
     GET  /api/status        → { status, timestamp }
     GET  /api/stats         → { success, total, today, timestamp }
     POST /api/send-link     → { success, email, message }
     POST /api/verify-link   → { success, message, data{...} }
     POST /api/auto          → { success, message, data{...}, log[...], durationMs }
     GET  /api/email/generate→ { success, email, username, domain, source }

   ────────────────────────────────────────────────────────────────
   SPOTIFY (audio full song — VISIONOS Tier 0 + yt-dlp Tier 1, v6.2):
     GET  /api/youtube/health             → { success, version, ytdlp, visitor, ... }
     GET  /api/youtube/diag?id=VIDEO_ID   → { success, verdict, resolved{...} }
     GET  /api/youtube/search?q=&limit=   → { success, query, count, items[...] }
     GET  /api/youtube/stream?q=          → { success, videoId, title, audioUrl, ... }
     GET  /api/youtube/audio?id=VIDEO_ID  → stream audio (Range 206)
     GET  /api/youtube/lyrics?q=          → { success, query, lyrics:{...} }

   ────────────────────────────────────────────────────────────────
   META:
     GET  /api/health   → status ringkas (versi, mount, uptime)
     GET  /api/_diag    → diagnostics lengkap (Node, env, mount)
     GET  /api          → info endpoint & daftar endpoint

   ────────────────────────────────────────────────────────────────
   CHANGELOG v3.2-spotify-v6.2
   ────────────────────────────────────────────────────────────────
   🔧 mountOptional 3-tier defensive (Spotify-only):
      Tier 1 — require OK + mod adalah Router → mount normal
      Tier 2 — require OK + mod BUKAN Router → 503 fallback
      Tier 3 — require GAGAL (MODULE_NOT_FOUND, syntax error,
               dep hilang, dll.) → 503 fallback
      Efek: syntax error di youtube/route.js TIDAK lagi
      merambat ke AM. AM sudah terpasang langsung di atas,
      tidak pernah melewati mountOptional.
   ✨ MOUNT_STATUS — tracking hasil mountOptional untuk
      /api/health dan /api/_diag.
   ✨ X-API-Version header — dipasang SETELAH AM mounts
      sehingga response AM tidak berubah (pure additive).
      Berlaku untuk /api/youtube/*, /api/health, /api/_diag,
      /api, dan catch-all 404.
   ✨ /api/health — status ringkas.
   ✨ /api/_diag — diagnostics lengkap (versi, Node, mount, env).
   ✨ catch-all 404 JSON — untuk /api/* di luar AM dan /youtube.
   🔧 /api info endpoint — tambah spotifyVersion, routeVersion,
      dan endpoint /diag di daftar Spotify.
   ────────────────────────────────────────────────────────────────
   KONTRAK AM TIDAK BERUBAH: 6 require + 6 router.use verbatim,
   version field di /api info tetap '2.3'.
   ================================================================ */
'use strict';

const express = require('express');
const router = express.Router();

/* ────────────────────────────────────────────────
   ALIGHT MOTION — mount WAJIB, VERBATIM v2.3
   JANGAN UBAH URUTAN, PREFIX, ATAU NAMA MODUL.
   ──────────────────────────────────────────────── */
const statusRoute     = require('./status/route');
const sendLinkRoute   = require('./send-link/route');
const verifyLinkRoute = require('./verify-link/route');
const statsRoute      = require('./stats/route');
const emailRoute      = require('./email/route');
const autoRoute       = require('./auto/route');

router.use('/status',      statusRoute);
router.use('/send-link',   sendLinkRoute);
router.use('/verify-link', verifyLinkRoute);
router.use('/stats',       statsRoute);
router.use('/email',       emailRoute);
router.use('/auto',        autoRoute);

/* ────────────────────────────────────────────────
   VERSIONS — diagnostic
   ──────────────────────────────────────────────── */
const AM_VERSION            = '2.3';
const SPOTIFY_LIB_VERSION   = '6.2';
const ROUTE_VERSION         = '3.2-spotify-v6.2';

/* ────────────────────────────────────────────────
   MOUNT_STATUS — tracking mountOptional
   ──────────────────────────────────────────────── */
const MOUNT_STATUS = {
  youtube: {
    mounted:    false,
    prefix:     '/youtube',
    modulePath: './youtube/route',
    error:      null,
    triedAt:    null
  }
};

/* ────────────────────────────────────────────────
   mountOptional — 3-tier defensive (Spotify-only)
   ────────────────────────────────────────────────
   JANGAN dipakai untuk mount AM — AM dipasang langsung
   dengan router.use() verbatim di atas.

   Tier 1: require OK + mod adalah Router function  → mount
   Tier 2: require OK + mod BUKAN Router function   → 503 fallback
   Tier 3: require GAGAL (alasan apa pun)           → 503 fallback

   Efek: kegagalan sub-router Spotify TIDAK pernah
   merambat ke AM. Sebelumnya `throw err` untuk
   non-MODULE_NOT_FOUND-self error akan membuat
   require('./app/api/route') melempar → AM ikut mati.
   ──────────────────────────────────────────────── */
function mountOptional(prefix, modulePath, statusKey) {
  const status = statusKey && MOUNT_STATUS[statusKey] ? MOUNT_STATUS[statusKey] : null;
  if (status) status.triedAt = new Date().toISOString();

  const mountFallback = (message, detail) => {
    if (status) {
      status.mounted = false;
      status.error   = detail || message;
    }
    router.use(prefix, (req, res) => {
      res.status(503).json({
        success: false,
        code:    'ERR_SUBROUTER_UNAVAILABLE',
        message,
        detail:  process.env.NODE_ENV === 'production' ? undefined : detail,
        path:    req.originalUrl
      });
    });
  };

  try {
    const mod = require(modulePath);

    /* Tier 2: bukan Router */
    if (!mod || typeof mod !== 'function') {
      console.warn(`[API] ${modulePath} tidak mengekspor Express Router`);
      mountFallback(
        `Sub-router ${prefix} tidak valid`,
        `${modulePath} tidak mengekspor fungsi Router Express`
      );
      return false;
    }

    /* Tier 1: OK */
    router.use(prefix, mod);
    if (status) {
      status.mounted = true;
      status.error   = null;
    }
    return true;
  } catch (err) {
    /* Tier 3: require gagal — alasan apa pun */
    const msg = err && err.message ? err.message : String(err);
    console.error(`[API] Gagal load ${modulePath}:`, msg.slice(0, 300));

    const isMissing = err && err.code === 'MODULE_NOT_FOUND';
    const publicMsg = isMissing
      ? `Sub-router ${prefix} belum tersedia di deployment ini`
      : `Sub-router ${prefix} gagal dimuat`;

    mountFallback(publicMsg, msg);
    return false;
  }
}

/* ────────────────────────────────────────────────
   SPOTIFY — YouTube full-song router (v6.2)
   Dipasang lewat mountOptional agar kegagalan Spotify
   TIDAK memengaruhi AM (AM sudah terpasang di atas).
   ──────────────────────────────────────────────── */
mountOptional('/youtube', './youtube/route', 'youtube');

/* ────────────────────────────────────────────────
   X-API-Version header (additive)
   ────────────────────────────────────────────────
   Dipasang SETELAH AM mounts sehingga response AM
   tidak berubah (AM tidak pernah melewati middleware
   ini). Berlaku untuk:
     • /api/youtube/*    (via /youtube mount)
     • /api              (info)
     • /api/health       (baru)
     • /api/_diag        (baru)
     • catch-all 404     (baru)
   ──────────────────────────────────────────────── */
router.use((req, res, next) => {
  res.setHeader('X-API-Version', ROUTE_VERSION);
  next();
});

/* ────────────────────────────────────────────────
   GET /api — info singkat
   ──────────────────────────────────────────────── */
router.get('/', (req, res) => {
  res.json({
    success:        true,
    name:           'IRGXYMODS API',
    version:        AM_VERSION,           // AM version — preserved
    spotifyVersion: SPOTIFY_LIB_VERSION,  // Spotify lib version
    routeVersion:   ROUTE_VERSION,        // Router file version
    timestamp:      new Date().toISOString(),
    endpoints: {
      alightMotion: [
        'GET  /api/status',
        'GET  /api/stats',
        'POST /api/send-link',
        'POST /api/verify-link',
        'POST /api/auto',
        'GET  /api/email/generate'
      ],
      spotify: [
        'GET  /api/youtube/health',
        'GET  /api/youtube/diag?id=VIDEO_ID',
        'GET  /api/youtube/search?q=&limit=',
        'GET  /api/youtube/stream?q=',
        'GET  /api/youtube/audio?id=VIDEO_ID',
        'GET  /api/youtube/lyrics?q='
      ],
      meta: [
        'GET  /api',
        'GET  /api/health',
        'GET  /api/_diag'
      ]
    }
  });
});

/* ────────────────────────────────────────────────
   GET /api/health — status ringkas
   ──────────────────────────────────────────────── */
router.get('/health', (req, res) => {
  res.json({
    success: true,
    status:  'ok',
    versions: {
      alightMotion: AM_VERSION,
      spotify:      SPOTIFY_LIB_VERSION,
      route:        ROUTE_VERSION
    },
    mounts: MOUNT_STATUS,
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

/* ────────────────────────────────────────────────
   GET /api/_diag — diagnostics lengkap
   ──────────────────────────────────────────────── */
router.get('/_diag', (req, res) => {
  const isProd = process.env.NODE_ENV === 'production';

  const mounts = isProd
    ? Object.fromEntries(
        Object.entries(MOUNT_STATUS).map(([k, v]) => [k, {
          mounted:  v.mounted,
          prefix:   v.prefix,
          triedAt:  v.triedAt,
          hasError: Boolean(v.error)
        }])
      )
    : MOUNT_STATUS;

  res.json({
    success: true,
    versions: {
      alightMotion: AM_VERSION,
      spotify:      SPOTIFY_LIB_VERSION,
      route:        ROUTE_VERSION
    },
    node: {
      version:  process.version,
      platform: process.platform,
      arch:     process.arch
    },
    env: isProd ? 'production' : (process.env.NODE_ENV || 'development'),
    mounts,
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

/* ────────────────────────────────────────────────
   CATCH-ALL 404 JSON untuk /api/* tak dikenal
   ────────────────────────────────────────────────
   Catatan:
   • /api/youtube/* yang tak dikenal sudah ditangani
     catch-all 404 internal youtube/route.js — sub-router
     tersebut yang membalas, bukan handler ini.
   • Handler ini hanya menangkap /api/* di luar AM dan
     /youtube (mis. /api/unknown, /api/foo/bar).
   • /api/youtube/* saat youtube gagal mount → 503
     fallback (dipasang oleh mountOptional), bukan 404.
   ──────────────────────────────────────────────── */
router.use((req, res) => {
  res.status(404).json({
    success: false,
    code:    'ERR_NOT_FOUND',
    message: `Endpoint tidak ditemukan: ${req.method} ${req.originalUrl}`,
    available: {
      alightMotion: [
        'GET  /api/status',
        'GET  /api/stats',
        'POST /api/send-link',
        'POST /api/verify-link',
        'POST /api/auto',
        'GET  /api/email/generate'
      ],
      spotify: [
        'GET  /api/youtube/health',
        'GET  /api/youtube/diag?id=VIDEO_ID',
        'GET  /api/youtube/search?q=&limit=',
        'GET  /api/youtube/stream?q=',
        'GET  /api/youtube/audio?id=VIDEO_ID',
        'GET  /api/youtube/lyrics?q='
      ],
      meta: [
        'GET  /api',
        'GET  /api/health',
        'GET  /api/_diag'
      ]
    }
  });
});

module.exports = router;