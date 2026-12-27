/* ================================================================
   IRGXYMODS — MAIN API ROUTER (v3.0)
   Path  : app/api/route.js
   Mount : server.js → app.use('/api', require('./app/api/route'))

   ────────────────────────────────────────────────────────────────
   CHANGELOG v3.0 (dari v2.6)
   ────────────────────────────────────────────────────────────────
   ✅ NEW #1: Runtime prefix anti-collision — assertDisjointPrefixes()
        Berjalan di startup sebelum mount. Cek semua 7 prefix
        (6 AM + 1 Spotify) pairwise: duplicate / overlap / intercept.
        Prefix overlap = Express .use() prefix interception → route
        salah handler. v3.0 fail-fast (static bug, bukan runtime).
   ✅ NEW #2: AM_FAIL_MODE / SPOTIFY_FAIL_MODE env (graceful|strict)
        Backward compat: STRICT_AM=1 → AM_FAIL_MODE=strict (warning).
        Default: graceful. Invalid value → warn + fallback graceful.
   ✅ NEW #3: GET /api/health — quick health endpoint
        200 healthy | 503 unhealthy, cacheable-off. Cocok untuk
        UptimeRobot / k8s liveness probe / Vercel health check.
   ✅ NEW #4: X-API-Version header — setiap response dari router
        untuk traceability log/CDN/proxy. Plus req.apiVersion.
   ✅ NEW #5: MOUNT_STATUS + timing — durationMs per entry
        diagnosa slow cold start / slow require().
   ✅ NEW #6: MOUNT_STATUS.startedAtMs — numeric, untuk uptime cepat
   ✅ NEW #7: /api + health field — {status, healthy, alightMotion:
        {mounted, total, allOk}, spotify: {mounted}, criticalErrors,
        prefixCollision}. Konsumen tidak perlu reduce manual.
   ✅ NEW #8: /api + Cache-Control: no-store — uptimeSec dinamis
   ✅ KEEP (dari v2.6):
        - mountFallback 503 (ERR_SUBROUTER_UNAVAILABLE/INVALID/LOAD_FAILED)
        - res.headersSent guard di catch-all
        - MOUNT_STATUS shape konsisten
        - STRICT_AM=1 backward compat
        - criticalErrors array di /_diag
   ✅ ANTI-COLLISION v3.0 (definitif):
        1. Static: assertDisjointPrefixes() lulus (7 prefix disjoint)
        2. Runtime: graceful fallback → AM gagal ≠ Spotify mati, dan
                    sebaliknya. Setiap sub-router independen penuh.
        3. Catch-all: /api/youtube/* → youtube catch-all (ERR_NOT_FOUND)
                     /api/status, /api/stats, dst → AM handler
                     /api/unknown → catch-all ini (ERR_API_NOT_FOUND)
   ✅ KONTRAK RESPONSE TIDAK BERUBAH (additive only).
   ✅ Version bump: 2.6 → 3.0

   ENDPOINTS (final):
     GET  /api                    root info + health + endpoints list
     GET  /api/health             quick health (200/503)          BARU
     GET  /api/_diag              full diagnostics
     GET  /api/status             Alight Motion
     GET  /api/stats              Alight Motion
     POST /api/send-link          Alight Motion
     POST /api/verify-link        Alight Motion
     POST /api/auto               Alight Motion
     GET  /api/email/generate     Alight Motion
     GET  /api/youtube/health     Spotify (yt-dlp + metadata)
     GET  /api/youtube/diag       Spotify
     GET  /api/youtube/search     Spotify
     GET  /api/youtube/stream     Spotify
     GET  /api/youtube/audio      Spotify
     GET  /api/youtube/lyrics     Spotify
     Any unknown /api/*           JSON 404 (ERR_API_NOT_FOUND)

   ERROR CODES:
     ERR_SUBROUTER_UNAVAILABLE  — file tidak ada (MODULE_NOT_FOUND)
     ERR_SUBROUTER_INVALID      — bukan Express Router
     ERR_SUBROUTER_LOAD_FAILED  — require() throw (syntax / dep missing)
     ERR_API_NOT_FOUND          — catch-all 404
     ERR_NOT_FOUND              — youtube/route.js catch-all (internal)
   ================================================================ */
'use strict';

const express = require('express');
const router = express.Router();

/* ══════════════ CONSTANTS ══════════════ */
const API_VERSION = '3.0';

/* ══════════════ ENV: fail mode resolver ══════════════
   AM_FAIL_MODE       = 'graceful' (default) | 'strict'
   SPOTIFY_FAIL_MODE  = 'graceful' (default) | 'strict'
   STRICT_AM=1        = deprecated alias → AM_FAIL_MODE=strict
   ══════════════════════════════════════════════════ */
function resolveFailMode(envName, legacyEnvName) {
  const raw = process.env[envName];
  const val = String(raw || '').toLowerCase().trim();

  if (val === 'strict') return 'strict';
  if (val === 'graceful') return 'graceful';

  if (raw && val !== '') {
    console.warn(
      `[API] ⚠ Invalid ${envName}="${raw}" — expected "graceful"|"strict", defaulting to graceful`
    );
  }

  if (legacyEnvName && process.env[legacyEnvName] === '1') {
    console.warn(
      `[API] ⚠ Deprecated env ${legacyEnvName}=1 — use ${envName}=strict instead`
    );
    return 'strict';
  }
  return 'graceful';
}

const FAIL_MODE = {
  alightMotion: resolveFailMode('AM_FAIL_MODE', 'STRICT_AM'),
  spotify:      resolveFailMode('SPOTIFY_FAIL_MODE', null)
};

/* ══════════════ MOUNT STATUS ══════════════ */
const MOUNT_STATUS = {
  version: API_VERSION,
  startedAt: new Date().toISOString(),
  startedAtMs: Date.now(),
  alightMotion: {},
  spotify: null,
  criticalErrors: [],
  prefixCollision: null,
  failMode: FAIL_MODE
};

/* ══════════════ MIDDLEWARE: X-API-Version header ══════════════
   Set di setiap response agar log/proxy/CDN bisa track version.
   ═══════════════════════════════════════════════════════════════ */
router.use((req, res, next) => {
  res.setHeader('X-API-Version', API_VERSION);
  req.apiVersion = API_VERSION;
  next();
});

/* ══════════════ PREFIX UTILITIES ══════════════
   normalizePrefix: pastikan leading '/', strip trailing '/'
   prefixMatches  : apakah mountPrefix (dari router.use) akan
                    meng-intercept testPath (sebagai request path)?
                    Jika ya → collision.
   ═══════════════════════════════════════════════════════════════ */
function normalizePrefix(p) {
  let s = String(p || '').trim();
  if (!s) throw new Error('API prefix must be non-empty string');
  if (s.charAt(0) !== '/') s = '/' + s;
  if (s.length > 1 && s.slice(-1) === '/') s = s.slice(0, -1);
  return s;
}

function prefixMatches(mountPrefix, testPath) {
  if (testPath === mountPrefix) return true;
  if (mountPrefix === '/') return true; // root mount intercepts everything
  if (
    testPath.length > mountPrefix.length &&
    testPath.indexOf(mountPrefix + '/') === 0
  ) {
    return true;
  }
  return false;
}

/* assertDisjointPrefixes — pairwise check semua prefix.
   Throw di startup jika ada overlap → static bug, gagal loud. */
function assertDisjointPrefixes(prefixes, labels) {
  const normalized = prefixes.map(normalizePrefix);
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      const a = normalized[i];
      const b = normalized[j];
      const la = labels ? labels[i] : a;
      const lb = labels ? labels[j] : b;

      if (a === b) {
        throw new Error(
          `API prefix collision: "${a}" (${la}) === "${b}" (${lb})`
        );
      }
      if (prefixMatches(a, b)) {
        throw new Error(
          `API prefix overlap: "${a}" (${la}) intercepts "${b}" (${lb}) — ` +
          `request to ${b} would be handled by ${a}`
        );
      }
      if (prefixMatches(b, a)) {
        throw new Error(
          `API prefix overlap: "${b}" (${lb}) intercepts "${a}" (${la}) — ` +
          `request to ${a} would be handled by ${b}`
        );
      }
    }
  }
  return normalized;
}

/* ══════════════ STANDARD ERROR RESPONSE ══════════════ */
function makeErrorBody(opts) {
  const body = {
    success: false,
    code: opts.code,
    message: opts.message,
    method: opts.method,
    path: opts.path,
    version: API_VERSION
  };
  if (opts.hint) body.hint = opts.hint;
  if (opts.detail) body.detail = opts.detail;
  return body;
}

/* ══════════════ FALLBACK 503 MOUNT ══════════════
   Didaftarkan sebagai router.use(prefix, ...) supaya request
   ke sub-router yang gagal load dapat 503 JSON konsisten.
   ═══════════════════════════════════════════════════════════════ */
function mountFallback(prefix, code, message, hint, detail) {
  router.use(prefix, (req, res) => {
    if (res.headersSent) return;
    res.status(503).json(makeErrorBody({
      code,
      message,
      method: req.method,
      path: req.originalUrl,
      hint,
      detail
    }));
  });
}

/* ══════════════ UNIFIED MOUNT HELPER ══════════════
   Dipakai AM dan Spotify — satu code path, shape konsisten.

   Return:
     {
       mounted: boolean,
       prefix: string,
       path: string,
       durationMs: number,
       error?: string,       (hanya saat mounted=false)
       errorCode?: string    (hanya saat mounted=false)
     }

   Tiga jalur kegagalan:
     1. resolve fail (MODULE_NOT_FOUND) → ERR_SUBROUTER_UNAVAILABLE
     2. resolve fail (other)            → ERR_SUBROUTER_UNAVAILABLE
     3. require() throw                 → ERR_SUBROUTER_LOAD_FAILED
     4. export bukan function           → ERR_SUBROUTER_INVALID
   ═══════════════════════════════════════════════════════════════ */
function mountSubRouter(prefix, modulePath, label) {
  const t0 = Date.now();
  const norm = normalizePrefix(prefix);
  const durationMs = () => Date.now() - t0;

  /* Step 1: resolve — cek modul ADA tanpa eksekusi */
  try {
    require.resolve(modulePath);
  } catch (resolveErr) {
    const errCode = (resolveErr && resolveErr.code) || 'UNKNOWN';
    const errMsg = (resolveErr && resolveErr.message) || String(resolveErr);

    if (errCode === 'MODULE_NOT_FOUND') {
      console.warn(`[API] ⚠ ${label} not found: ${modulePath}`);
      mountFallback(
        norm,
        'ERR_SUBROUTER_UNAVAILABLE',
        `Sub-router ${norm} is not available in this deployment`,
        `Ensure file ${modulePath.replace('./', 'app/api/')}.js exists and is deployed correctly.`,
        errMsg
      );
      return {
        mounted: false,
        prefix: norm,
        path: modulePath,
        error: errMsg,
        errorCode: errCode,
        durationMs: durationMs()
      };
    }

    console.error(`[API] ✗ Resolve error ${label} (${modulePath}):`, errMsg);
    mountFallback(
      norm,
      'ERR_SUBROUTER_UNAVAILABLE',
      `Sub-router ${norm} failed to resolve`,
      'Check deployment file system permissions.',
      errMsg
    );
    return {
      mounted: false,
      prefix: norm,
      path: modulePath,
      error: errMsg,
      errorCode: errCode,
      durationMs: durationMs()
    };
  }

  /* Step 2: load & mount */
  try {
    const mod = require(modulePath);

    if (!mod || typeof mod !== 'function') {
      const errMsg = `${modulePath} does not export Express Router (typeof: ${typeof mod})`;
      console.warn(`[API] ⚠ ${label}: ${errMsg}`);
      mountFallback(
        norm,
        'ERR_SUBROUTER_INVALID',
        `Sub-router ${norm} is invalid (not an Express Router)`,
        'Ensure module.exports = router in the sub-router file.',
        errMsg
      );
      return {
        mounted: false,
        prefix: norm,
        path: modulePath,
        error: errMsg,
        errorCode: 'NOT_A_ROUTER',
        durationMs: durationMs()
      };
    }

    router.use(norm, mod);
    console.log(`[API] ✓ ${label}: ${norm}  (${modulePath})`);
    return {
      mounted: true,
      prefix: norm,
      path: modulePath,
      durationMs: durationMs()
    };

  } catch (loadErr) {
    const errCode = (loadErr && loadErr.code) || 'LOAD_ERROR';
    const errMsg = (loadErr && loadErr.message) || String(loadErr);
    console.error(`[API] ✗ Load error ${label} (${modulePath}):`, errMsg);
    mountFallback(
      norm,
      'ERR_SUBROUTER_LOAD_FAILED',
      `Sub-router ${norm} failed to load (internal error)`,
      'Check server logs and GET /api/_diag for details.',
      errMsg
    );
    return {
      mounted: false,
      prefix: norm,
      path: modulePath,
      error: errMsg,
      errorCode: errCode,
      durationMs: durationMs()
    };
  }
}

/* ══════════════ SUB-ROUTER DEFINITIONS ══════════════
   Urutan AM sesuai kontrak strict. Prefix Spotify /youtube
   disjoint dari 6 AM prefix (diverifikasi di bawah).
   ═══════════════════════════════════════════════════════════ */
const ALIGHT_MOTION_ROUTERS = [
  { prefix: '/status',      path: './status/route',      name: 'status'      },
  { prefix: '/send-link',   path: './send-link/route',   name: 'send-link'   },
  { prefix: '/verify-link', path: './verify-link/route', name: 'verify-link' },
  { prefix: '/stats',       path: './stats/route',       name: 'stats'       },
  { prefix: '/email',       path: './email/route',       name: 'email'       },
  { prefix: '/auto',        path: './auto/route',        name: 'auto'        }
];

const SPOTIFY_ROUTER = {
  prefix: '/youtube',
  path: './youtube/route',
  name: 'spotify'
};

/* ══════════════ ANTI-COLLISION: assert disjoint prefixes BEFORE mounting ══════════════
   Static code check — fail-fast di startup jika ada prefix overlap.
   Prefix overlap = Express .use() interception → route salah handler.
   Ini adalah bug konfigurasi (bukan runtime failure), throw oke.
   ═══════════════════════════════════════════════════════════════════════════════════════ */
try {
  const allPrefixes = [
    ...ALIGHT_MOTION_ROUTERS.map(r => r.prefix),
    SPOTIFY_ROUTER.prefix
  ];
  const allLabels = [
    ...ALIGHT_MOTION_ROUTERS.map(r => `AM:${r.name}`),
    `Spotify:${SPOTIFY_ROUTER.name}`
  ];
  assertDisjointPrefixes(allPrefixes, allLabels);
  console.log(`[API] ✓ Prefix anti-collision OK (${allPrefixes.length} prefixes disjoint)`);
} catch (collisionErr) {
  MOUNT_STATUS.prefixCollision = collisionErr.message;
  console.error(`[API] ✗ FATAL: ${collisionErr.message}`);
  throw collisionErr;
}

/* ══════════════ MOUNT: ALIGHT MOTION (6 prefix) ══════════════ */
for (const r of ALIGHT_MOTION_ROUTERS) {
  const result = mountSubRouter(r.prefix, r.path, `Alight Motion:${r.name}`);
  MOUNT_STATUS.alightMotion[r.name] = result;

  if (!result.mounted) {
    MOUNT_STATUS.criticalErrors.push({
      area: 'alightMotion',
      name: r.name,
      prefix: result.prefix,
      error: result.error,
      errorCode: result.errorCode
    });

    if (FAIL_MODE.alightMotion === 'strict') {
      const strictErr = new Error(
        `Alight Motion sub-router ${result.prefix} failed to load: ${result.error}`
      );
      strictErr.code = result.errorCode;
      console.error(`[API] AM_FAIL_MODE=strict → throwing for ${result.prefix}`);
      throw strictErr;
    }
  }
}

/* ══════════════ MOUNT: SPOTIFY (/youtube) ══════════════ */
const spotifyResult = mountSubRouter(
  SPOTIFY_ROUTER.prefix,
  SPOTIFY_ROUTER.path,
  'Spotify'
);
MOUNT_STATUS.spotify = spotifyResult;

if (!spotifyResult.mounted) {
  MOUNT_STATUS.criticalErrors.push({
    area: 'spotify',
    name: 'spotify',
    prefix: spotifyResult.prefix,
    error: spotifyResult.error,
    errorCode: spotifyResult.errorCode
  });

  if (FAIL_MODE.spotify === 'strict') {
    const strictErr = new Error(
      `Spotify sub-router ${spotifyResult.prefix} failed to load: ${spotifyResult.error}`
    );
    strictErr.code = spotifyResult.errorCode;
    console.error(`[API] SPOTIFY_FAIL_MODE=strict → throwing for ${spotifyResult.prefix}`);
    throw strictErr;
  }
}

/* ══════════════ HEALTH SUMMARY ══════════════
   healthy   : semua AM mounted + Spotify mounted
   degraded  : minimal satu mounted (AM partial atau Spotify only)
   unhealthy : tidak ada yang mounted
   ═════════════════════════════════════════════ */
function computeHealth() {
  const amEntries = Object.values(MOUNT_STATUS.alightMotion);
  const amMounted = amEntries.filter(v => v && v.mounted).length;
  const amTotal = amEntries.length;
  const allAmOk = amTotal > 0 && amMounted === amTotal;
  const spotifyMounted = Boolean(
    MOUNT_STATUS.spotify && MOUNT_STATUS.spotify.mounted
  );

  let status;
  if (allAmOk && spotifyMounted) status = 'healthy';
  else if (amMounted > 0 || spotifyMounted) status = 'degraded';
  else status = 'unhealthy';

  return {
    status,
    healthy: status !== 'unhealthy',
    alightMotion: { mounted: amMounted, total: amTotal, allOk: allAmOk },
    spotify: { mounted: spotifyMounted },
    criticalErrors: MOUNT_STATUS.criticalErrors.length,
    prefixCollision: MOUNT_STATUS.prefixCollision
  };
}

/* ══════════════ GET /api — root info + health + endpoints ══════════════ */
router.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const health = computeHealth();
  const amMountedMap = Object.fromEntries(
    Object.entries(MOUNT_STATUS.alightMotion).map(([k, v]) => [k, Boolean(v && v.mounted)])
  );
  const spotifyMounted = Boolean(
    MOUNT_STATUS.spotify && MOUNT_STATUS.spotify.mounted
  );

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
        : '(not mounted — see /api/_diag)',
      meta: [
        'GET  /api',
        'GET  /api/health',
        'GET  /api/_diag'
      ]
    }
  });
});

/* ══════════════ GET /api/health — quick health (200/503) ══════════════
   Cocok untuk UptimeRobot, k8s liveness probe, Vercel health check.
   Tidak expose env detail — pakai /api/_diag untuk itu.
   ═══════════════════════════════════════════════════════════════════════ */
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

/* ══════════════ GET /api/_diag — full diagnostics ══════════════ */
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
      amFailMode: FAIL_MODE.alightMotion,
      spotifyFailMode: FAIL_MODE.spotify,
      strictAmDeprecated: process.env.STRICT_AM === '1',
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
    prefixCollision: MOUNT_STATUS.prefixCollision,
    health: computeHealth(),
    timestamp: new Date().toISOString()
  });
});

/* ══════════════ CATCH-ALL 404 untuk /api/* ══════════════
   Urutan paling akhir — semua mount + route di atas sudah terdaftar.

   Routing matrix:
     /api/youtube/unknown         → youtube catch-all (ERR_NOT_FOUND)
     /api/youtube/* (503 case)    → mountFallback (ERR_SUBROUTER_*)
     /api/status, /api/stats…     → AM sub-router (mounted)
     /api/status/* (503 case)     → mountFallback (ERR_SUBROUTER_*)
     /api/unknown-anything        → catch-all ini (ERR_API_NOT_FOUND)
   ═══════════════════════════════════════════════════════════════════ */
router.use((req, res, next) => {
  if (res.headersSent) return;
  res.status(404).json(makeErrorBody({
    code: 'ERR_API_NOT_FOUND',
    message: 'API endpoint not found',
    method: req.method,
    path: req.originalUrl,
    hint: 'See GET /api for available endpoints.'
  }));
});

module.exports = router;