/* ================================================================
   IRGXYMODS — MAIN API ROUTER
   Path : app/api/route.js
   Mount: server.js -> app.use('/api', require('./app/api/route'))

   Sub-router:
     [Alight Motion — kontrak STRICT, tidak diubah]
       /status        /send-link    /verify-link
       /stats         /email        /auto

     [Spotify Clone — opsional, audio full song via YouTube]
       /youtube/health
       /youtube/search
       /youtube/stream
       /youtube/audio
   ================================================================ */
'use strict';

const express = require('express');
const router = express.Router();

/* ────────────────────────────────────────────────
   Alight Motion sub-router (WAJIB, sesuai kontrak final)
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
   - Jika file ada & mengekspor Router -> di-mount normal
   - Jika file tidak ada (MODULE_NOT_FOUND utk path itu
     sendiri) -> pasang fallback 503 JSON, server tetap hidup
   - Error lain (syntax/runtime saat require) tetap
     dilempar ke atas supaya kelihatan di log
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
   Spotify (audio full song via YouTube yt-dlp)
   Prefix /youtube TIDAK bentrok dengan Alight Motion:
   semua path Alight Motion di atas sudah pakai
   /status /send-link /verify-link /stats /email /auto.
   ──────────────────────────────────────────────── */
mountOptional('/youtube', './youtube/route');

/* ────────────────────────────────────────────────
   GET /api  — info root untuk debugging
   ──────────────────────────────────────────────── */
router.get('/', (req, res) => {
  res.json({
    success: true,
    name: 'IRGXYMODS API',
    version: '2.2',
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
        'GET  /api/youtube/audio?id=VIDEO_ID'
      ]
    }
  });
});

module.exports = router;
