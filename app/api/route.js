/* ================================================================
   IRGXYMODS — MAIN API ROUTER
   Path  : app/api/route.js
   Mount : server.js → app.use('/api', require('./app/api/route'))

   ALIGHT MOTION (kontrak STRICT — tidak diubah):
     GET  /api/status        → { status, timestamp }
     GET  /api/stats         → { success, total, today, timestamp }
     POST /api/send-link     → { success, email, message }
     POST /api/verify-link   → { success, message, data{...} }
     POST /api/auto          → { success, message, data{...}, log[...], durationMs }
     GET  /api/email/generate→ { success, email, username, domain, source }

   SPOTIFY (audio full song via yt-dlp):
     GET  /api/youtube/health             → { success, version, ytdlp, backendBase, cached }
     GET  /api/youtube/search?q=&limit=   → { success, query, count, items[...] }
     GET  /api/youtube/stream?q=          → { success, videoId, title, artist, audioUrl, ... }
     GET  /api/youtube/audio?id=VIDEO_ID  → stream audio (Range 206)
     GET  /api/youtube/lyrics?q=          → { success, query, lyrics:{...} }
   ================================================================ */
'use strict';

const express = require('express');
const router = express.Router();

/* ────────────────────────────────────────────────
   ALIGHT MOTION — mount WAJIB, sesuai urutan & prefix final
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
   Safe optional mount
   - Ada & export Router → mount normal
   - MODULE_NOT_FOUND utk path itu sendiri → pasang fallback 503 JSON
   - Error lain (syntax/runtime require) → dilempar ke atas
   ──────────────────────────────────────────────── */
function mountOptional(prefix, modulePath) {
  try {
    const mod = require(modulePath);
    if (!mod || typeof mod !== 'function') {
      console.warn(`[API] ${modulePath} tidak mengekspor Express Router`);
      router.use(prefix, (req, res) => {
        res.status(503).json({
          success: false,
          message: `Sub-router ${prefix} tidak valid`,
          path: req.originalUrl
        });
      });
      return false;
    }
    router.use(prefix, mod);
    return true;
  } catch (err) {
    const isMissingSelf =
      err &&
      err.code === 'MODULE_NOT_FOUND' &&
      typeof err.message === 'string' &&
      err.message.includes(modulePath);

    if (isMissingSelf) {
      console.warn(`[API] Sub-router opsional tidak ditemukan: ${modulePath}`);
      router.use(prefix, (req, res) => {
        res.status(503).json({
          success: false,
          message: `Sub-router ${prefix} belum tersedia di deployment ini`,
          path: req.originalUrl
        });
      });
      return false;
    }
    throw err;
  }
}

/* ────────────────────────────────────────────────
   SPOTIFY — audio full song via YouTube (yt-dlp)
   Prefix /youtube unik, tidak bentrok dengan Alight Motion.
   youtube/route.js v3.0 sudah punya catch-all 404 sendiri,
   jadi request tak dikenal di bawah /api/youtube/* akan dibalas
   JSON 404 oleh sub-router (bukan oleh router utama).
   ──────────────────────────────────────────────── */
mountOptional('/youtube', './youtube/route');

/* ────────────────────────────────────────────────
   GET /api — info singkat untuk debug
   ──────────────────────────────────────────────── */
router.get('/', (req, res) => {
  res.json({
    success: true,
    name: 'IRGXYMODS API',
    version: '2.3',
    timestamp: new Date().toISOString(),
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
        'GET  /api/youtube/search?q=&limit=',
        'GET  /api/youtube/stream?q=',
        'GET  /api/youtube/audio?id=VIDEO_ID',
        'GET  /api/youtube/lyrics?q='
      ]
    }
  });
});

module.exports = router;
