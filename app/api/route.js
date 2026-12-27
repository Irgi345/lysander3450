/* ================================================================
   IRGXYMODS — MAIN API ROUTER (v2.5)
   Path  : app/api/route.js
   Mount : server.js → app.use('/api', require('./app/api/route'))

   ────────────────────────────────────────────────────────────────
   CHANGELOG v2.5 (dari v2.4)
   ────────────────────────────────────────────────────────────────
   ✅ mountOptional refactor — pendekatan 2-tahap:
        Step 1: require.resolve(modulePath) → cek modul ADA tanpa
                mengeksekusinya. Tidak ada file = fallback 503
                graceful. Tidak lagi bergantung pada string matching
                err.message (fragile terhadap versi Node).
        Step 2: require(modulePath) → load & mount. Error internal
                (syntax, transitive dep hilang) → throw per design.
   ✅ /_diag env diperluas — expose YTDLP_* flags v5.1 (cacheDir,
      jsRuntimes, remoteComponents, playerClients, audioFormat,
      forceIpv4) → debug throttle fix tanpa buka /api/youtube/health.
   ✅ Header comment update: youtube/route.js v5.0 → v5.1
   ✅ Version bump: 2.4 → 2.5

   KONTRAK RESPONSE TIDAK BERUBAH (additive only):
     GET  /api/status         Alight Motion — dari status/route.js
     GET  /api/stats          Alight Motion — dari stats/route.js
     POST /api/send-link      Alight Motion — dari send-link/route.js
     POST /api/verify-link    Alight Motion — dari verify-link/route.js
     POST /api/auto           Alight Motion — dari auto/route.js
     GET  /api/email/generate Alight Motion — dari email/route.js
     GET  /api/youtube/health Spotify — dari youtube/route.js v5.1
     GET  /api/youtube/diag   Spotify — dari youtube/route.js v5.1
     GET  /api/youtube/search Spotify — dari youtube/route.js v5.1
     GET  /api/youtube/stream Spotify — dari youtube/route.js v5.1
     GET  /api/youtube/audio  Spotify — dari youtube/route.js v5.1
     GET  /api/youtube/lyrics Spotify — dari youtube/route.js v5.1
     GET  /api                root info — enhanced (additive)
     GET  /api/_diag          BARU — diagnostic (additive)
     Any unknown /api/*       BARU — JSON 404 (additive)

   ANTI-COLLISION VERIFIED:
     Alight Motion prefix: /status /send-link /verify-link /stats
                           /email /auto
     Spotify prefix      : /youtube
     → Tidak overlap. Router order tidak mempengaruhi hasil karena
       prefix disjoint (Express skip non-matching mounts).
   ================================================================ */
'use strict';

const express = require('express');
const router = express.Router();

/* ════════════════════════════════════════════════
   MOUNT STATUS — global, untuk diagnosa
   ════════════════════════════════════════════════ */
const MOUNT_STATUS = {
  version: '2.5',
  startedAt: new Date().toISOString(),
  alightMotion: {},
  spotify: null
};

/* ════════════════════════════════════════════════
   ALIGHT MOTION — WAJIB, tidak boleh gagal senyap
   Urutan sesuai kontrak strict (tidak diubah)
   ════════════════════════════════════════════════ */
const ALIGHT_MOTION_ROUTERS = [
  { prefix: '/status',      path: './status/route',      name: 'status'      },
  { prefix: '/send-link',   path: './send-link/route',   name: 'send-link'   },
  { prefix: '/verify-link', path: './verify-link/route', name: 'verify-link' },
  { prefix: '/stats',       path: './stats/route',       name: 'stats'       },
  { prefix: '/email',       path: './email/route',       name: 'email'       },
  { prefix: '/auto',        path: './auto/route',        name: 'auto'        }
];

for (const r of ALIGHT_MOTION_ROUTERS) {
  try {
    const mod = require(r.path);
    if (!mod || typeof mod !== 'function') {
      throw new Error(`Sub-router ${r.name} tidak mengekspor Express Router`);
    }
    router.use(r.prefix, mod);
    MOUNT_STATUS.alightMotion[r.name] = {
      mounted: true,
      prefix: r.prefix,
      path: r.path
    };
    console.log(`[API] ✓ Alight Motion: ${r.prefix}  (${r.path})`);
  } catch (err) {
    MOUNT_STATUS.alightMotion[r.name] = {
      mounted: false,
      prefix: r.prefix,
      path: r.path,
      error: err.message
    };
    console.error(`[API] ✗ Alight Motion: ${r.prefix} → ${err.message}`);
    /* Alight Motion adalah fitur inti — throw supaya deployment gagal
       di startup, bukan saat request. Kalau AM gagal, seluruh API
       memang tidak layak jalan. */
    throw err;
  }
}

/* ════════════════════════════════════════════════
   mountOptional — untuk fitur opsional (Spotify)
   Return: { mounted: boolean, error?: string }

   Pendekatan 2-tahap (v2.5):
     Step 1: require.resolve() — cek modul ADA tanpa mengeksekusinya.
             File tidak ada → 503 graceful (deployment tetap jalan).
     Step 2: require() — load & mount. Modul ada tapi rusak (syntax
             error, transitive dep hilang) → throw (per design:
             admin perlu tahu ada bug nyata di youtube/route.js).

   Tidak lagi bergantung pada string matching err.message
   ('Cannot find module ...') yang fragile terhadap versi Node.
   require.resolve() memberi keputusan eksplisit "module ada/tidak"
   tanpa side-effect eksekusi.
   ════════════════════════════════════════════════ */
function mountOptional(prefix, modulePath) {
  /* ── Step 1: cek keberadaan modul (no execution) ── */
  try {
    require.resolve(modulePath);
  } catch (resolveErr) {
    if (resolveErr && resolveErr.code === 'MODULE_NOT_FOUND') {
      console.warn(`[API] ⚠ Opsional tidak ditemukan: ${modulePath}`);
      router.use(prefix, (req, res) => {
        res.status(503).json({
          success: false,
          code: 'ERR_SUBROUTER_UNAVAILABLE',
          message: `Sub-router ${prefix} belum tersedia di deployment ini`,
          path: req.originalUrl,
          hint: `Pastikan file ${modulePath.replace('./', 'app/api/')}.js ada dan ter-deploy dengan benar.`
        });
      });
      return { mounted: false, error: 'MODULE_NOT_FOUND' };
    }
    /* Error resolve lain (mis. permissions) → propagate */
    console.error(`[API] ✗ Error resolve ${prefix}:`, resolveErr && resolveErr.message);
    throw resolveErr;
  }

  /* ── Step 2: modul ada, coba load & mount ── */
  try {
    const mod = require(modulePath);

    if (!mod || typeof mod !== 'function') {
      console.warn(`[API] ⚠ ${modulePath} tidak mengekspor Express Router`);
      router.use(prefix, (req, res) => {
        res.status(503).json({
          success: false,
          code: 'ERR_SUBROUTER_INVALID',
          message: `Sub-router ${prefix} tidak valid (bukan Express Router)`,
          path: req.originalUrl
        });
      });
      return { mounted: false, error: 'NOT_A_ROUTER' };
    }

    router.use(prefix, mod);
    console.log(`[API] ✓ Opsional: ${prefix}  (${modulePath})`);
    return { mounted: true };

  } catch (err) {
    /* Modul ada tapi gagal load — syntax error, transitive missing dep,
       dsb. Propagate ke server.js supaya admin tahu ada bug nyata.
       Tidak ada fallback 503 diam-diam. */
    console.error(`[API] ✗ Error saat load ${prefix}:`, err && err.message);
    throw err;
  }
}

/* ════════════════════════════════════════════════
   SPOTIFY — audio full song via YouTube (yt-dlp)
   Prefix /youtube unik — tidak overlap dengan 6 prefix Alight Motion:
     /status /send-link /verify-link /stats /email /auto
   youtube/route.js v5.1 punya catch-all 404 sendiri untuk unknown
   path di bawah /api/youtube/* (ERR_NOT_FOUND).
   ════════════════════════════════════════════════ */
MOUNT_STATUS.spotify = mountOptional('/youtube', './youtube/route');

/* ════════════════════════════════════════════════
   GET /api — info singkat + mount status aktual
   ════════════════════════════════════════════════ */
router.get('/', (req, res) => {
  const amMounted = Object.fromEntries(
    Object.entries(MOUNT_STATUS.alightMotion).map(([k, v]) => [k, v.mounted])
  );
  const spotifyMounted = Boolean(MOUNT_STATUS.spotify?.mounted);

  res.json({
    success: true,
    name: 'IRGXYMODS API',
    version: MOUNT_STATUS.version,
    timestamp: new Date().toISOString(),
    mounted: {
      alightMotion: amMounted,
      spotify: spotifyMounted
    },
    endpoints: {
      alightMotion: [
        'GET  /api/status',
        'GET  /api/stats',
        'POST /api/send-link',
        'POST /api/verify-link',
        'POST /api/auto',
        'GET  /api/email/generate'
      ],
      spotify: spotifyMounted
        ? [
            'GET  /api/youtube/health',
            'GET  /api/youtube/diag?id=VIDEO_ID',
            'GET  /api/youtube/search?q=&limit=',
            'GET  /api/youtube/stream?q=',
            'GET  /api/youtube/audio?id=VIDEO_ID',
            'GET  /api/youtube/lyrics?q='
          ]
        : '(belum ter-mount — lihat /api/_diag)'
    }
  });
});

/* ════════════════════════════════════════════════
   GET /api/_diag — diagnosa lengkap
   Berguna untuk cek: node version, uptime, env, mount detail
   ════════════════════════════════════════════════ */
router.get('/_diag', (req, res) => {
  res.json({
    success: true,
    version: MOUNT_STATUS.version,
    startedAt: MOUNT_STATUS.startedAt,
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
    platform: process.platform,
    pid: process.pid,
    env: {
      nodeEnv: process.env.NODE_ENV || '(unset)',
      vercel: Boolean(process.env.VERCEL),
      /* YouTube/Spotify v5.1 — flags untuk debug throttle fix */
      hasYtdlpPath: Boolean(process.env.YTDLP_PATH),
      hasBackendBase: Boolean(process.env.BACKEND_BASE_URL),
      ytdlpDebug: process.env.YTDLP_DEBUG === '1',
      hasCacheDir: Boolean(process.env.YTDLP_CACHE_DIR),
      hasJsRuntimes: Boolean(process.env.YTDLP_JS_RUNTIMES),
      hasRemoteComponents: Boolean(process.env.YTDLP_REMOTE_COMPONENTS),
      hasPlayerClients: Boolean(process.env.YTDLP_PLAYER_CLIENTS),
      hasAudioFormat: Boolean(process.env.YTDLP_AUDIO_FORMAT),
      forceIpv4: process.env.YTDLP_FORCE_IPV4 === '1'
    },
    mounts: {
      alightMotion: MOUNT_STATUS.alightMotion,
      spotify: MOUNT_STATUS.spotify
    },
    timestamp: new Date().toISOString()
  });
});

/* ════════════════════════════════════════════════
   CATCH-ALL 404 untuk /api/*
   HARUS paling akhir — semua mount di atas sudah terdaftar.

   Perilaku:
   - /api/youtube/unknown       → youtube router catch-all
                                   → ERR_NOT_FOUND (dari youtube)
   - /api/youtube/* (503 case)  → mountOptional fallback
                                   → ERR_SUBROUTER_UNAVAILABLE
   - /api/status, /api/stats…   → AM sub-router (mounted)
   - /api/unknown-anything      → catch-all ini
                                   → ERR_API_NOT_FOUND
   ════════════════════════════════════════════════ */
router.use((req, res) => {
  res.status(404).json({
    success: false,
    code: 'ERR_API_NOT_FOUND',
    message: 'Endpoint API tidak ditemukan',
    method: req.method,
    path: req.originalUrl,
    hint: 'Lihat GET /api untuk daftar endpoint yang tersedia.'
  });
});

module.exports = router;
