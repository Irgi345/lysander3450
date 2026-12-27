/* ================================================================
   IRGXYMODS — MAIN API ROUTER (v3.1-spotify-safe)
   Path  : app/api/route.js
   Mount : server.js → app.use('/api', require('./app/api/route'))

   ────────────────────────────────────────────────────────────────
   CHANGELOG v3.1 (dari v2.3-safe yang user kirim)
   ────────────────────────────────────────────────────────────────
   ⚠ ALIGHT MOTION — VERBATIM v2.3 — TIDAK DISENTUH / DIUBAH / DIHAPUS:
       6 sub-router di-require LANGSUNG di top-level + router.use
       di urutan PERSIS sama:
         status → send-link → verify-link → stats → email → auto
       Kontrak lama dipertahankan: kalau salah satu AM require throw,
       module crash total (fail-fast by design "AM fitur inti").
       Alasan: v2.3 sudah TERBUKTI "tidak error" saat deploy. Blok
       ini DILINDUNGI — perubahan hanya boleh ADDITIVE di luar blok
       (mis. tracking MOUNT_STATUS setelah semua require sukses).

   ✅ SPOTIFY — DIPERBAIKI agar 100% resilient:
       • mountOptional jadi 3-tier defensive:
           Tier 1: require.resolve() — file ADA?
                   Tidak → 503 ERR_SUBROUTER_UNAVAILABLE
           Tier 2: require() — load modul
                   throw → 503 ERR_SUBROUTER_LOAD_FAILED (graceful)
                   [v2.3 throw → berisiko crash server; v3.1 tidak]
           Tier 3: validate export — typeof function?
                   Tidak → 503 ERR_SUBROUTER_INVALID
       • Field `detail` berisi error asli (bukan disembunyikan)
       • Prefix tetap `/youtube` — disjoint dari 6 AM prefix

   ✅ NEW: MOUNT_STATUS tracking (additive, tidak ubah mount):
       • alightMotion: 6 entry (di-set setelah blok require sukses)
       • spotify: hasil return mountOptional + error detail

   ✅ NEW: GET /api/_diag — diagnostic lengkap
   ✅ NEW: GET /api/health — quick health (200/503)
   ✅ NEW: X-API-Version header global
   ✅ NEW: Cache-Control: no-store untuk /api (uptimeSec dinamis)
   ✅ NEW: catch-all 404 JSON untuk /api/* + res.headersSent guard
   ✅ NEW: /api endpoint listing include diag + health
   ✅ NEW: env expose YTDLP_* flags di /_diag (debug v5.1)

   ANTI-COLLISION VERIFIED:
     AM prefix      : /status /send-link /verify-link /stats /email /auto
     Spotify prefix : /youtube
     → 6 AM prefix disjoint dari /youtube
     → AM gagal = crash total (by design v2.3, protected block)
     → Spotify gagal = 503 per-prefix (tidak crash AM / server)
   ================================================================ */
'use strict';

const express = require('express');
const router = express.Router();

/* ══════════════ CONSTANTS ══════════════ */
const API_VERSION = '3.1-spotify-safe';

/* ══════════════ MOUNT STATUS ══════════════ */
const MOUNT_STATUS = {
  version: API_VERSION,
  startedAt: new Date().toISOString(),
  startedAtMs: Date.now(),
  alightMotion: {},
  spotify: null,
  criticalErrors: []
};

/* ══════════════ X-API-Version header global ══════════════ */
router.use((req, res, next) => {
  res.setHeader('X-API-Version', API_VERSION);
  req.apiVersion = API_VERSION;
  next();
});

/* ══════════════════════════════════════════════════════════════
   ALIGHT MOTION — VERBATIM v2.3 — JANGAN DIUBAH / DIHAPUS / DISENTUH
   ══════════════════════════════════════════════════════════════
   Kontrak STRICT v2.3:
     • 6 sub-router di-require LANGSUNG di top-level
     • Urutan mount: status → send-link → verify-link → stats → email → auto
     • Kalau salah satu file AM missing / error saat require → throw
       → module load fail → server crash (by design, "AM fitur inti")
     • Prefix tidak boleh diubah

   Kode di bawah ini VERBATIM dari v2.3 yang sudah TERBUKTI "tidak
   error" saat deploy. Perubahan hanya boleh ADDITIVE di luar blok
   ini (mis. tracking MOUNT_STATUS setelah semua require sukses).
   ══════════════════════════════════════════════════════════════ */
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
/* ══════════════ END ALIGHT MOTION BLOCK (VERBATIM v2.3) ══════════════ */

/* Track AM mounted (additive — hanya jalan kalau semua require di atas sukses) */
MOUNT_STATUS.alightMotion = {
  status:        { mounted: true, prefix: '/status',      path: './status/route'      },
  'send-link':   { mounted: true, prefix: '/send-link',   path: './send-link/route'   },
  'verify-link': { mounted: true, prefix: '/verify-link', path: './verify-link/route' },
  stats:         { mounted: true, prefix: '/stats',       path: './stats/route'       },
  email:         { mounted: true, prefix: '/email',       path: './email/route'       },
  auto:          { mounted: true, prefix: '/auto',        path: './auto/route'        }
};

/* ══════════════════════════════════════════════════════════════
   mountOptional — untuk fitur opsional (Spotify)
   3-tier defensive:
     Tier 1: require.resolve() — file ADA?
             Tidak → 503 ERR_SUBROUTER_UNAVAILABLE (graceful)
     Tier 2: require() — load modul
             throw → 503 ERR_SUBROUTER_LOAD_FAILED (graceful)
     Tier 3: validate export — function Router?
             Tidak → 503 ERR_SUBROUTER_INVALID (graceful)

   Return: { mounted, prefix, path, durationMs, error?, errorCode? }

   PERBEDAAN dari v2.3:
     v2.3 : throw pada load error (syntax/transitive missing) →
            berisiko crash server kalau youtube/route.js rusak
     v3.1 : semua kegagalan jadi 503 graceful → Spotify gagal
            TIDAK PERNAH meng-crash AM / server
   ══════════════════════════════════════════════════════════════ */
function mountOptional(prefix, modulePath, label) {
  const t0 = Date.now();
  const durationMs = () => Date.now() - t0;
  const prefixFallback = (code, message, hint, detail) => {
    router.use(prefix, (req, res) => {
      if (res.headersSent) return;
      const body = {
        success: false,
        code,
        message,
        method: req.method,
        path: req.originalUrl,
        version: API_VERSION
      };
      if (hint) body.hint = hint;
      if (detail) body.detail = detail;
      res.status(503).json(body);
    });
  };

  /* ── Tier 1: resolve ── */
  try {
    require.resolve(modulePath);
  } catch (resolveErr) {
    const errCode = (resolveErr && resolveErr.code) || 'UNKNOWN';
    const errMsg = (resolveErr && resolveErr.message) || String(resolveErr);

    if (errCode === 'MODULE_NOT_FOUND') {
      console.warn(`[API] ⚠ ${label} tidak ditemukan: ${modulePath}`);
      prefixFallback(
        'ERR_SUBROUTER_UNAVAILABLE',
        `Sub-router ${prefix} belum tersedia di deployment ini`,
        `Pastikan file app/api/${modulePath.replace(/^\.\//, '')}.js ada dan ter-deploy dengan benar.`,
        errMsg
      );
      return { mounted: false, prefix, path: modulePath, error: errMsg, errorCode: errCode, durationMs: durationMs() };
    }

    console.error(`[API] ✗ Resolve error ${label} (${modulePath}):`, errMsg);
    prefixFallback(
      'ERR_SUBROUTER_UNAVAILABLE',
      `Sub-router ${prefix} gagal di-resolve`,
      'Periksa file system permission deployment.',
      errMsg
    );
    return { mounted: false, prefix, path: modulePath, error: errMsg, errorCode: errCode, durationMs: durationMs() };
  }

  /* ── Tier 2 & 3: load + validate ── */
  try {
    const mod = require(modulePath);

    if (!mod || typeof mod !== 'function') {
      const errMsg = `${modulePath} tidak mengekspor Express Router (typeof: ${typeof mod})`;
      console.warn(`[API] ⚠ ${label}: ${errMsg}`);
      prefixFallback(
        'ERR_SUBROUTER_INVALID',
        `Sub-router ${prefix} tidak valid (bukan Express Router)`,
        'Pastikan file berisi module.exports = router.',
        errMsg
      );
      return { mounted: false, prefix, path: modulePath, error: errMsg, errorCode: 'NOT_A_ROUTER', durationMs: durationMs() };
    }

    router.use(prefix, mod);
    console.log(`[API] ✓ ${label}: ${prefix} (${modulePath})`);
    return { mounted: true, prefix, path: modulePath, durationMs: durationMs() };

  } catch (loadErr) {
    const errCode = (loadErr && loadErr.code) || 'LOAD_ERROR';
    const errMsg = (loadErr && loadErr.message) || String(loadErr);
    console.error(`[API] ✗ Load error ${label} (${modulePath}):`, errMsg);
    prefixFallback(
      'ERR_SUBROUTER_LOAD_FAILED',
      `Sub-router ${prefix} gagal di-load (internal error)`,
      'Periksa log server dan GET /api/_diag untuk detail.',
      errMsg
    );
    return { mounted: false, prefix, path: modulePath, error: errMsg, errorCode: errCode, durationMs: durationMs() };
  }
}

/* ══════════════ SPOTIFY — mount via defensive mountOptional ══════════════ */
MOUNT_STATUS.spotify = mountOptional('/youtube', './youtube/route', 'Spotify');

if (!MOUNT_STATUS.spotify.mounted) {
  MOUNT_STATUS.criticalErrors.push({
    area: 'spotify',
    name: 'spotify',
    prefix: MOUNT_STATUS.spotify.prefix,
    error: MOUNT_STATUS.spotify.error,
    errorCode: MOUNT_STATUS.spotify.errorCode
  });
}

/* ══════════════ HEALTH SUMMARY ══════════════ */
function computeHealth() {
  const amEntries = Object.values(MOUNT_STATUS.alightMotion);
  const amMounted = amEntries.filter(v => v && v.mounted).length;
  const amTotal = amEntries.length;
  const allAmOk = amTotal > 0 && amMounted === amTotal;
  const spotifyMounted = Boolean(MOUNT_STATUS.spotify && MOUNT_STATUS.spotify.mounted);

  let status;
  if (allAmOk && spotifyMounted) status = 'healthy';
  else if (amMounted > 0 || spotifyMounted) status = 'degraded';
  else status = 'unhealthy';

  return {
    status,
    healthy: status !== 'unhealthy',
    alightMotion: { mounted: amMounted, total: amTotal, allOk: allAmOk },
    spotify: { mounted: spotifyMounted },
    criticalErrors: MOUNT_STATUS.criticalErrors.length
  };
}

/* ══════════════ GET /api — root info ══════════════ */
router.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const health = computeHealth();
  const amMountedMap = Object.fromEntries(
    Object.entries(MOUNT_STATUS.alightMotion).map(([k, v]) => [k, Boolean(v && v.mounted)])
  );
  const spotifyMounted = Boolean(MOUNT_STATUS.spotify && MOUNT_STATUS.spotify.mounted);

  res.json({
    success: true,
    name: 'IRGXYMODS API',
    version: API_VERSION,
    timestamp: new Date().toISOString(),
    uptimeSec: Math.round((Date.now() - MOUNT_STATUS.startedAtMs) / 1000),
    health,
    mounted: {
      alightMotion: amMountedMap,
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
        : '(belum ter-mount — lihat /api/_diag)',
      meta: [
        'GET  /api',
        'GET  /api/health',
        'GET  /api/_diag'
      ]
    }
  });
});

/* ══════════════ GET /api/health — quick health ══════════════ */
router.get('/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const health = computeHealth();
  res.status(health.healthy ? 200 : 503).json({
    success: health.healthy,
    version: API_VERSION,
    status: health.status,
    alightMotion: health.alightMotion,
    spotify: health.spotify,
    criticalErrors: health.criticalErrors,
    timestamp: new Date().toISOString()
  });
});

/* ══════════════ GET /api/_diag — diagnostic lengkap ══════════════ */
router.get('/_diag', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  res.json({
    success: true,
    version: API_VERSION,
    startedAt: MOUNT_STATUS.startedAt,
    startedAtMs: MOUNT_STATUS.startedAtMs,
    uptimeSec: Math.round((Date.now() - MOUNT_STATUS.startedAtMs) / 1000),
    node: process.version,
    platform: process.platform,
    pid: process.pid,
    env: {
      nodeEnv: process.env.NODE_ENV || '(unset)',
      vercel: Boolean(process.env.VERCEL),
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
    criticalErrors: MOUNT_STATUS.criticalErrors,
    health: computeHealth(),
    timestamp: new Date().toISOString()
  });
});

/* ══════════════ CATCH-ALL 404 untuk /api/* ══════════════ */
router.use((req, res, next) => {
  if (res.headersSent) return;
  res.status(404).json({
    success: false,
    code: 'ERR_API_NOT_FOUND',
    message: 'Endpoint API tidak ditemukan',
    method: req.method,
    path: req.originalUrl,
    version: API_VERSION,
    hint: 'Lihat GET /api untuk daftar endpoint yang tersedia.'
  });
});

module.exports = router;
