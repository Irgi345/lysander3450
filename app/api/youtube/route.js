/* ================================================================
   IRGXYMODS — YOUTUBE AUDIO PROXY ROUTER (v5.1)
   Path  : app/api/youtube/route.js
   Mount : router.use('/youtube', require('./youtube/route'))
   Match : js/spotify.js v5.1 + html/spotify.html v4.1
           + css/spotify.css v4.1 + server.js v2 + app/api/route.js v2.3

/* ================================================================
   IRGXYMODS — YOUTUBE AUDIO PROXY ROUTER (v6.0)
   Path  : app/api/youtube/route.js
   Mount : router.use('/youtube', require('./youtube/route'))
   Match : js/spotify.js v5.2 + html/spotify.html v4.1
           + css/spotify.css v4.2 + server.js v2 + app/api/route.js v3.1

   ────────────────────────────────────────────────────────────────
   CHANGELOG v6.0 (di atas v5.1 — Innertube Tier 0)
   ────────────────────────────────────────────────────────────────
   ✨ NEW — Tier 0 InnerTube (ANDROID_VR) via axios, tanpa dependency
      baru. POST /youtubei/v1/player → streamingData.adaptiveFormats
      → pilih audio itag terbaik (140/251/139/250/249/141).
      Fallback otomatis ke chain yt-dlp v5.1 bila gagal.
   🔧 ANDROID_VR range cap ≤1 MiB/request (menghindari 403 open-ended).
   🔧 Negative cache 60 detik untuk kegagalan Innertube.
   🔧 Retry 403 di /audio melewati Innertube agar tidak loop.
   🔧 UA upstream mengikuti sumber (Innertube vs yt-dlp).
   ────────────────────────────────────────────────────────────────
   KONTRAK RESPONSE TETAP SAMA dengan v5.1 — tidak ada breaking
   change untuk frontend.
   ================================================================ */
'use strict';

const express = require('express');
const axios = require('axios');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const router = express.Router();

/* ────────────────────────────────────────────────
   CONFIG DASAR
   ──────────────────────────────────────────────── */
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
const BACKEND_BASE_URL = (process.env.BACKEND_BASE_URL || '').replace(/\/+$/, '');
const DEBUG = process.env.YTDLP_DEBUG === '1';

const SEARCH_TIMEOUT_MS = Number(process.env.YTDLP_SEARCH_TIMEOUT_MS || 30000);
const META_TIMEOUT_MS   = Number(process.env.YTDLP_META_TIMEOUT_MS   || 25000);
const URL_TIMEOUT_MS    = Number(process.env.YTDLP_URL_TIMEOUT_MS    || 22000);
const UPSTREAM_TIMEOUT  = Number(process.env.YTDLP_UPSTREAM_TIMEOUT_MS || 30000);
const HEAD_TIMEOUT_MS   = Number(process.env.YTDLP_HEAD_TIMEOUT_MS   || 8000);
const LYRICS_TIMEOUT_MS = Number(process.env.YTDLP_LYRICS_TIMEOUT_MS || 10000);

const URL_TTL_MS    = Number(process.env.YTDLP_URL_TTL_MS    || 25 * 60 * 1000);
const META_TTL_MS   = Number(process.env.YTDLP_META_TTL_MS   || 30 * 60 * 1000);
const STREAM_TTL_MS = Number(process.env.YTDLP_STREAM_TTL_MS || 20 * 60 * 1000);
const LYRICS_TTL_MS = Number(process.env.YTDLP_LYRICS_TTL_MS || 60 * 60 * 1000);
const LENGTH_TTL_MS = Number(process.env.YTDLP_LENGTH_TTL_MS || 60 * 60 * 1000);

const MAX_CACHE_ENTRIES = 200;
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.YTDLP_CONCURRENCY || 3)));

const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const LRCLIB_UA = 'IRGXYMODS/1.0 (https://irgxymods.my.id)';

/* ────────────────────────────────────────────────
   ★ INNERTUBE TIER 0 CONFIG (v6.0)
   ──────────────────────────────────────────────── */
const INNERTUBE_ENABLED = process.env.INNERTUBE_ENABLED !== '0';
const INNERTUBE_ENDPOINT = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const INNERTUBE_TIMEOUT_MS = Number(process.env.INNERTUBE_TIMEOUT_MS || 6000);
const INNERTUBE_CLIENT_VERSION = process.env.INNERTUBE_CLIENT_VERSION || '1.61.48';
const INNERTUBE_CLIENT_ID = '28';
const INNERTUBE_MAX_RANGE_BYTES = Number(process.env.INNERTUBE_MAX_RANGE_BYTES || 1024 * 1024);
const INNERTUBE_FAIL_TTL_MS = Number(process.env.INNERTUBE_FAIL_TTL_MS || 60 * 1000);

const INNERTUBE_UA = process.env.INNERTUBE_UA
  || `com.google.android.apps.youtube.vr.oculus/${INNERTUBE_CLIENT_VERSION} (Linux; U; Android 12; en_US; Oculus Quest 3; Build/SQ3A.220605.009.A1; Cronet/132.0.6808.3)`;

const AUDIO_ITAG_PRIORITY = (process.env.INNERTUBE_ITAG_PRIORITY || '140,251,139,250,249,141')
  .split(',').map(s => s.trim()).filter(Boolean);

function makeVisitorData() {
  try {
    return Buffer.from(Array.from({ length: 16 }, () => Math.floor(Math.random() * 256)))
      .toString('base64').replace(/=+$/, '');
  } catch { return ''; }
}
const INNERTUBE_VISITOR_DATA = process.env.INNERTUBE_VISITOR_DATA || makeVisitorData();

/* ────────────────────────────────────────────────
   ★ ANTI-THROTTLE CONFIGURATION (v5.1)
   ──────────────────────────────────────────────── */
const YTDLP_CACHE_DIR = process.env.YTDLP_CACHE_DIR || '/tmp/yt-dlp-cache';
try {
  if (!fs.existsSync(YTDLP_CACHE_DIR)) {
    fs.mkdirSync(YTDLP_CACHE_DIR, { recursive: true });
  }
} catch (e) {
  if (DEBUG) console.warn('[init] gagal mkdir cache dir:', e.message);
}

const JS_RUNTIMES = (() => {
  const env = process.env.YTDLP_JS_RUNTIMES;
  if (env !== undefined) {
    return env.split(',').map(s => s.trim()).filter(Boolean);
  }
  const list = [];
  if (process.execPath) list.push(`node:${process.execPath}`);
  list.push('deno');
  return list;
})();

const REMOTE_COMPONENTS = process.env.YTDLP_REMOTE_COMPONENTS !== undefined
  ? process.env.YTDLP_REMOTE_COMPONENTS.trim()
  : 'ejs:github';

const PLAYER_CLIENT_CHAIN = (process.env.YTDLP_PLAYER_CLIENTS || 'android_vr,web_safari,web_embedded,web')
  .split(',').map(s => s.trim()).filter(Boolean);

const AUDIO_FORMAT_SELECTOR = process.env.YTDLP_AUDIO_FORMAT
  || '140/251/139/250/249/141/bestaudio[ext=m4a]/bestaudio';

const FORCE_IPV4 = process.env.YTDLP_FORCE_IPV4 === '1';

/* ────────────────────────────────────────────────
   CACHE MAPS
   ──────────────────────────────────────────────── */
const urlCache          = new Map();
const metaCache         = new Map();
const streamCache       = new Map();
const lyricsCache       = new Map();
const lengthCache       = new Map();
const innertubeFailCache = new Map(); // v6.0 negative cache

/* ────────────────────────────────────────────────
   LOW-LEVEL: semaphore + yt-dlp executor
   ──────────────────────────────────────────────── */
let _activeYtDlp = 0;
const _pendingQueue = [];

function acquireSlot() {
  return new Promise((resolve) => {
    if (_activeYtDlp < CONCURRENCY) {
      _activeYtDlp++;
      return resolve();
    }
    _pendingQueue.push(resolve);
  });
}

function releaseSlot() {
  _activeYtDlp = Math.max(0, _activeYtDlp - 1);
  const next = _pendingQueue.shift();
  if (next) {
    _activeYtDlp++;
    next();
  }
}

/* ────────────────────────────────────────────────
   ★ MODERN ARGS BUILDER (anti-throttle, v5.1)
   ──────────────────────────────────────────────── */
function buildModernArgs({ client = null, includeRemote = true, includeCacheDir = true } = {}) {
  const args = [];
  args.push('--no-js-runtimes');
  for (const rt of JS_RUNTIMES) {
    args.push('--js-runtimes', rt);
  }
  if (includeRemote && REMOTE_COMPONENTS) {
    args.push('--remote-components', REMOTE_COMPONENTS);
  }
  if (includeCacheDir && YTDLP_CACHE_DIR) {
    args.push('--cache-dir', YTDLP_CACHE_DIR);
  }
  const clientStr = client || PLAYER_CLIENT_CHAIN.join(',');
  if (clientStr) {
    args.push('--extractor-args', `youtube:player_client=${clientStr}`);
  }
  if (FORCE_IPV4) args.push('--force-ipv4');
  return args;
}

/* ────────────────────────────────────────────────
   LOW-LEVEL: execFile yt-dlp
   ──────────────────────────────────────────────── */
function execYtDlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP_BIN,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 25 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || 'yt-dlp failed').trim();
          const e = new Error(msg);
          e.code = err.code;
          e.killed = err.killed;
          e.stderr = String(stderr || '');
          if (DEBUG) console.warn('[yt-dlp] fail:', msg.slice(0, 300));
          return reject(e);
        }
        if (DEBUG) {
          const hint = args.find(a => /^https?:\/\//.test(a) || a.startsWith('ytsearch')) || args[0];
          console.log('[yt-dlp] ok:', hint, stdout.length, 'bytes');
        }
        resolve(String(stdout));
      }
    );
  });
}

function isUnknownOptionError(msg) {
  return /no such option|unrecognized arguments|unknown option|error:\s*no such/i.test(String(msg || ''));
}

function isRemoteComponentError(msg) {
  return /remote.?component|ejs|challenge\s*solver|js\s*runtime/i.test(String(msg || ''));
}

/* ────────────────────────────────────────────────
   ★ runYtDlp — 3-tier fallback ladder (v5.1)
   ──────────────────────────────────────────────── */
async function runYtDlp(baseArgs, timeoutMs, opts = {}) {
  const attempts = [];

  if (opts.modern !== false) {
    attempts.push([...buildModernArgs({
      client: opts.client,
      includeRemote: true,
      includeCacheDir: true
    }), ...baseArgs]);

    if (REMOTE_COMPONENTS) {
      attempts.push([...buildModernArgs({
        client: opts.client,
        includeRemote: false,
        includeCacheDir: true
      }), ...baseArgs]);
    }
  }
  attempts.push(baseArgs);

  await acquireSlot();
  try {
    let lastErr = null;
    for (let i = 0; i < attempts.length; i++) {
      try {
        return await execYtDlp(attempts[i], timeoutMs);
      } catch (e) {
        lastErr = e;
        const argErr = isUnknownOptionError(e.message);
        const rcErr = isRemoteComponentError(e.message);
        if (!argErr && !rcErr) throw e;
        if (DEBUG) console.warn(`[yt-dlp] tier ${i + 1} gagal (arg/remote), coba tier ${i + 2}`);
      }
    }
    throw lastErr;
  } finally {
    releaseSlot();
  }
}

/* ────────────────────────────────────────────────
   CACHE + UTILS
   ──────────────────────────────────────────────── */
function cacheGet(map, key) {
  const item = map.get(key);
  if (!item) return null;
  if (Date.now() > item.expiresAt) { map.delete(key); return null; }
  map.delete(key);
  map.set(key, item);
  return item;
}

function cacheSet(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHE_ENTRIES) {
    const k = map.keys().next().value;
    map.delete(k);
  }
}

function parseJsonSafe(text, label) {
  try { return JSON.parse(text); }
  catch { throw new Error(`${label}: JSON tidak valid`); }
}

function toMs(sec) {
  const n = Number(sec);
  if (!isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1000);
}

function sanitizeQuery(q) {
  return String(q || '')
    .replace(/[<>"'`\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function hashQuery(q) {
  let h = 0;
  for (let i = 0; i < q.length; i++) {
    h = ((h << 5) - h + q.charCodeAt(i)) | 0;
  }
  return String(h);
}

function pickThumbnail(info) {
  if (info && Array.isArray(info.thumbnails) && info.thumbnails.length) {
    const usable = info.thumbnails.filter(t => t && t.url);
    const mid = usable.find(t => (t.width || 0) <= 640) || usable[usable.length - 1];
    if (mid?.url) return mid.url;
  }
  if (info?.thumbnail) return info.thumbnail;
  if (info?.id) return `https://i.ytimg.com/vi/${info.id}/hqdefault.jpg`;
  return '';
}

function buildProxyBase(req) {
  if (BACKEND_BASE_URL) return BACKEND_BASE_URL;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

function buildAudioProxyUrl(req, videoId) {
  return `${buildProxyBase(req)}/api/youtube/audio?id=${encodeURIComponent(videoId)}`;
}

function normalizeSearchEntry(entry) {
  const id = String(entry.id || '');
  return {
    id,
    videoId: id,
    name: entry.title || 'Tanpa Judul',
    artist: entry.channel || entry.uploader || 'YouTube',
    album: '',
    artwork: pickThumbnail(entry),
    artworkSmall: id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : '',
    durationMs: toMs(entry.duration),
    uri: id ? `https://www.youtube.com/watch?v=${id}` : '',
    previewUrl: '',
    audioUrl: ''
  };
}

function errorJson(res, status, code, message, extra = {}) {
  return res.status(status).json({
    success: false,
    code,
    message,
    ...extra
  });
}

/* ────────────────────────────────────────────────
   RANGE PARSER
   ──────────────────────────────────────────────── */
function parseBrowserRange(rangeHeader) {
  if (!rangeHeader) return { type: 'none' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m) return { type: 'none' };

  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return { type: 'none' };

  if (!startStr && endStr) {
    const suffix = parseInt(endStr, 10);
    if (!isFinite(suffix) || suffix <= 0) return { type: 'none' };
    return { type: 'suffix', suffix };
  }

  const start = parseInt(startStr, 10);
  if (!isFinite(start) || start < 0) return { type: 'none' };

  if (endStr) {
    const end = parseInt(endStr, 10);
    if (!isFinite(end) || end < start) return { type: 'none' };
    return { type: 'closed', start, end };
  }

  return { type: 'open', start };
}

/* ────────────────────────────────────────────────
   ★ NEGOTIATE UPSTREAM RANGE (v5.1)
   ──────────────────────────────────────────────── */
function negotiateRange(browserRange, totalLength) {
  if (!browserRange || browserRange.type === 'none') {
    return { upstreamRange: null, responseRange: null };
  }

  if (browserRange.type === 'closed') {
    let end = browserRange.end;
    if (totalLength && end >= totalLength) end = totalLength - 1;
    return {
      upstreamRange: `bytes=${browserRange.start}-${end}`,
      responseRange: totalLength ? `bytes ${browserRange.start}-${end}/${totalLength}` : null
    };
  }

  if (browserRange.type === 'open') {
    if (totalLength) {
      if (browserRange.start >= totalLength) {
        return { invalid: true, totalLength };
      }
      return {
        upstreamRange: `bytes=${browserRange.start}-${totalLength - 1}`,
        responseRange: `bytes ${browserRange.start}-${totalLength - 1}/${totalLength}`
      };
    }
    return {
      upstreamRange: `bytes=${browserRange.start}-`,
      responseRange: null
    };
  }

  if (browserRange.type === 'suffix') {
    if (!totalLength) {
      return { upstreamRange: null, responseRange: null };
    }
    const start = Math.max(0, totalLength - browserRange.suffix);
    return {
      upstreamRange: `bytes=${start}-${totalLength - 1}`,
      responseRange: `bytes ${start}-${totalLength - 1}/${totalLength}`
    };
  }

  return { upstreamRange: null, responseRange: null };
}

/* ────────────────────────────────────────────────
   ★ CAP RANGE UNTUK INNERTUBE (v6.0)
   ANDROID_VR menolak range open-ended / terlalu besar.
   ──────────────────────────────────────────────── */
function capRangeForInnertube(range, maxBytes, totalLength) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(range || ''));
  if (!m) return range;

  const start = parseInt(m[1], 10);
  if (!isFinite(start) || start < 0) return range;

  let end = m[2] ? parseInt(m[2], 10) : null;
  const cap = start + Math.max(1, maxBytes) - 1;

  if (end === null || !isFinite(end) || end > cap) end = cap;
  if (totalLength && totalLength > 0 && end >= totalLength) end = totalLength - 1;
  if (end < start) return range;

  return `bytes=${start}-${end}`;
}

/* ────────────────────────────────────────────────
   METADATA RESOLVER
   ──────────────────────────────────────────────── */
async function resolveMeta(videoId) {
  const cached = cacheGet(metaCache, videoId);
  if (cached) return cached.meta;

  const stdout = await runYtDlp(
    [
      '--dump-single-json',
      '--no-warnings',
      '--skip-download',
      '--no-playlist',
      `https://www.youtube.com/watch?v=${videoId}`
    ],
    META_TIMEOUT_MS
  );

  const info = parseJsonSafe(stdout, 'Metadata yt-dlp');
  const meta = {
    id: videoId,
    videoId,
    name: info.title || 'Tanpa Judul',
    artist: info.uploader || info.channel || 'YouTube',
    album: info.album || '',
    artwork: pickThumbnail(info) || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    artworkSmall: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
    durationMs: toMs(info.duration),
    uri: `https://www.youtube.com/watch?v=${videoId}`
  };

  cacheSet(metaCache, videoId, { meta, expiresAt: Date.now() + META_TTL_MS });
  return meta;
}

/* ────────────────────────────────────────────────
   ★ INNERTUBE TIER 0 RESOLVER (v6.0)
   POST /youtubei/v1/player → adaptiveFormats → URL audio.
   ──────────────────────────────────────────────── */
function innertubeHasN(url) {
  try {
    return new URL(url).searchParams.has('n') ? 1 : 0;
  } catch { return 0; }
}

async function resolveViaInnertube(videoId) {
  if (!INNERTUBE_ENABLED) throw new Error('Innertube disabled');

  const client = {
  clientName: 'VISIONOS',
  clientVersion: '1.02',        // versi yang dikenal baik per 2026
  deviceMake: 'Apple',
  deviceModel: 'RealityDevice17,1',
  osName: 'visionOS',
  osVersion: '26.5.23O471',
  hl: 'en', gl: 'US'
};
  if (INNERTUBE_VISITOR_DATA) client.visitorData = INNERTUBE_VISITOR_DATA;

  const payload = {
    context: { client },
    videoId,
    contentCheckOk: true,
    racyCheckOk: true
  };

  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': INNERTUBE_UA,
    'X-YouTube-Client-Name': INNERTUBE_CLIENT_ID,
    'X-YouTube-Client-Version': INNERTUBE_CLIENT_VERSION,
    'Origin': 'https://www.youtube.com',
    'Referer': 'https://www.youtube.com/'
  };

  const resp = await axios.post(INNERTUBE_ENDPOINT, payload, {
    headers,
    timeout: INNERTUBE_TIMEOUT_MS,
    maxRedirects: 3,
    validateStatus: s => s === 200
  });

  const data = resp.data || {};
  const status = data?.playabilityStatus?.status;
  if (status && status !== 'OK') {
    const reason = data?.playabilityStatus?.reason || status;
    throw new Error(`Innertube playability ${status}: ${reason}`);
  }

  const formats = data?.streamingData?.adaptiveFormats;
  if (!Array.isArray(formats) || !formats.length) {
    throw new Error('Innertube: adaptiveFormats kosong');
  }

  const audioFormats = formats.filter(f =>
    f && typeof f.url === 'string' && f.url && /^audio\//i.test(f.mimeType || '')
  );
  if (!audioFormats.length) {
    throw new Error('Innertube: tidak ada audio format dengan url');
  }

  const rank = (f) => {
    const idx = AUDIO_ITAG_PRIORITY.indexOf(String(f.itag));
    return idx === -1 ? AUDIO_ITAG_PRIORITY.length : idx;
  };

  audioFormats.sort((a, b) => {
    const na = innertubeHasN(a.url);
    const nb = innertubeHasN(b.url);
    if (na !== nb) return na - nb; // utamakan tanpa n
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
  });

  const best = audioFormats[0];
  const url = best.url;

  let hasN = false;
  let nLength = 0;
  try {
    const u = new URL(url);
    const n = u.searchParams.get('n');
    if (n) { hasN = true; nLength = n.length; }
  } catch {}

  return {
    url,
    client: 'ANDROID_VR',
    clientIndex: 0,
    formatId: String(best.itag || ''),
    mimeType: best.mimeType || 'audio/mp4',
    bitrate: Number(best.bitrate) || 0,
    hasN,
    nLength,
    nSolved: hasN && nLength > 20,
    source: 'innertube',
    expiresAt: Date.now() + URL_TTL_MS
  };
}

/* ────────────────────────────────────────────────
   ★ AUDIO URL RESOLVER (v6.0)
   Tier 0: Innertube → Tier 1+: yt-dlp v5.1.
   ──────────────────────────────────────────────── */
async function resolveAudioUrl(videoId, { forceFresh = false, clientIndex = 0, skipInnertube = false } = {}) {
  if (!forceFresh) {
    const cached = cacheGet(urlCache, videoId);
    if (cached) return cached;
  } else {
    urlCache.delete(videoId);
  }

  /* ── Tier 0: Innertube ───────────────────────── */
  if (!skipInnertube && INNERTUBE_ENABLED) {
    const failed = cacheGet(innertubeFailCache, videoId);
    if (forceFresh || !failed) {
      try {
        const entry = await resolveViaInnertube(videoId);
        cacheSet(urlCache, videoId, entry);
        innertubeFailCache.delete(videoId);
        if (DEBUG) {
          console.log(`[resolveAudioUrl] ${videoId} → innertube itag=${entry.formatId} bitrate=${entry.bitrate} hasN=${entry.hasN}`);
        }
        return entry;
      } catch (e) {
        if (DEBUG) console.warn(`[resolveAudioUrl] innertube gagal: ${e.message.slice(0, 160)}`);
        cacheSet(innertubeFailCache, videoId, { expiresAt: Date.now() + INNERTUBE_FAIL_TTL_MS });
        // lanjut ke chain yt-dlp
      }
    } else if (DEBUG) {
      console.log(`[resolveAudioUrl] ${videoId} skip innertube (fail cache)`);
    }
  }

  /* ── Tier 1+: yt-dlp (v5.1) ──────────────────── */
  const clients = PLAYER_CLIENT_CHAIN.length ? PLAYER_CLIENT_CHAIN : ['android_vr'];
  let lastErr = null;

  for (let i = clientIndex; i < clients.length; i++) {
    const client = clients[i];

    for (let retry = 0; retry <= 1; retry++) {
      try {
        const stdout = await runYtDlp(
          [
            '-f', AUDIO_FORMAT_SELECTOR,
            '--print', '%(format_id)s',
            '--print', '%(url)s',
            '--no-warnings',
            '--no-playlist',
            `https://www.youtube.com/watch?v=${videoId}`
          ],
          URL_TIMEOUT_MS,
          { client }
        );

        const lines = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        const url = lines.find(l => /^https?:\/\//.test(l)) || '';
        if (!url) throw new Error('yt-dlp tidak mengembalikan URL audio');

        const formatId = lines.find(l => l !== url) || '';

        let hasN = false;
        let nLength = 0;
        try {
          const u = new URL(url);
          const nParam = u.searchParams.get('n');
          if (nParam) { hasN = true; nLength = nParam.length; }
        } catch {}

        const entry = {
          url,
          client,
          clientIndex: i,
          formatId,
          mimeType: '',
          bitrate: 0,
          hasN,
          nLength,
          nSolved: hasN && nLength > 20,
          source: 'ytdlp',
          expiresAt: Date.now() + URL_TTL_MS
        };
        cacheSet(urlCache, videoId, entry);
        if (DEBUG) {
          console.log(`[resolveAudioUrl] ${videoId} → ytdlp client=${client} itag=${formatId} hasN=${hasN} nLen=${nLength}`);
        }
        return entry;
      } catch (e) {
        lastErr = e;
        if (DEBUG) console.warn(`[resolveAudioUrl] client=${client} retry=${retry} gagal:`, e.message.slice(0, 160));
        const is403 = /403|forbidden/i.test(e.message || '');
        if (is403) break;
        if (retry === 0) await new Promise(r => setTimeout(r, 300));
      }
    }
  }

  throw lastErr || new Error('Gagal resolve URL audio');
}

/* ────────────────────────────────────────────────
   ★ CONTENT-LENGTH PROBE (v6.0 — UA opsional)
   ──────────────────────────────────────────────── */
async function probeContentLength(audioUrl, ua = UA) {
  try {
    const res = await axios.head(audioUrl, {
      headers: { 'User-Agent': ua, 'Accept': '*/*' },
      timeout: HEAD_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: s => s >= 200 && s < 400
    });
    const cl = parseInt(res.headers['content-length'] || '0', 10);
    if (isFinite(cl) && cl > 0) return cl;
  } catch (e) {
    if (DEBUG) console.warn('[probe HEAD] gagal:', e.message);
  }

  try {
    const res = await axios.get(audioUrl, {
      headers: { 'User-Agent': ua, 'Accept': '*/*', 'Range': 'bytes=0-0' },
      responseType: 'stream',
      timeout: HEAD_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: s => s === 206 || s === 200
    });
    try { res.data.destroy(); } catch {}

    if (res.status === 206) {
      const cr = res.headers['content-range'] || '';
      const m = /\/(\d+)\s*$/.exec(cr);
      if (m) return parseInt(m[1], 10);
    }
    const cl = parseInt(res.headers['content-length'] || '0', 10);
    if (isFinite(cl) && cl > 0) return cl;
  } catch (e) {
    if (DEBUG) console.warn('[probe Range 0-0] gagal:', e.message);
  }

  return null;
}

/* ────────────────────────────────────────────────
   URL EXPIRE PARSER
   ──────────────────────────────────────────────── */
function parseUrlExpiry(url) {
  try {
    const u = new URL(url);
    const exp = u.searchParams.get('expire');
    if (!exp) return null;
    const sec = parseInt(exp, 16);
    if (!isFinite(sec)) return null;
    return Math.max(0, sec - Math.floor(Date.now() / 1000));
  } catch { return null; }
}

/* ════════════════════════════════════════════════
   GET /api/youtube/health (v6.0)
   ════════════════════════════════════════════════ */
router.get('/health', async (req, res) => {
  try {
    const version = (await runYtDlp(['--version'], 8000, { modern: false })).trim();
    return res.json({
      success: true,
      version: '6.0',
      ytdlp: version,
      backendBase: buildProxyBase(req),
      concurrency: CONCURRENCY,
      resolverChain: ['innertube', 'ytdlp'],
      innertube: {
        enabled: INNERTUBE_ENABLED,
        client: 'ANDROID_VR',
        clientVersion: INNERTUBE_CLIENT_VERSION,
        endpoint: INNERTUBE_ENDPOINT,
        maxRangeBytes: INNERTUBE_MAX_RANGE_BYTES,
        failCache: innertubeFailCache.size,
        timeoutMs: INNERTUBE_TIMEOUT_MS
      },
      cache: {
        urls: urlCache.size,
        meta: metaCache.size,
        streams: streamCache.size,
        lyrics: lyricsCache.size,
        lengths: lengthCache.size,
        innertubeFails: innertubeFailCache.size
      },
      env: {
        ytdlpPath: YTDLP_BIN,
        backendBaseUrl: BACKEND_BASE_URL || '(auto)',
        debug: DEBUG,
        forceIpv4: FORCE_IPV4,
        cacheDir: YTDLP_CACHE_DIR
      },
      throttleFix: {
        enabled: JS_RUNTIMES.length > 0 && REMOTE_COMPONENTS !== '',
        jsRuntimes: JS_RUNTIMES,
        remoteComponents: REMOTE_COMPONENTS || '(disabled)',
        playerClients: PLAYER_CLIENT_CHAIN,
        audioFormat: AUDIO_FORMAT_SELECTOR,
        note: 'Jika throttleFix.enabled=false, audio akan terpotong ~1 menit'
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return errorJson(res, 500, 'ERR_YTDLP_MISSING',
      'yt-dlp tidak tersedia atau gagal dijalankan',
      {
        error: err.message,
        hint: 'Termux: pkg install python ffmpeg && pip install -U "yt-dlp[default]" | Ubuntu/Debian: sudo apt install -y python3 ffmpeg && sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp'
      }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/search (v5.1 — tidak berubah)
   ════════════════════════════════════════════════ */
router.get('/search', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return errorJson(res, 400, 'ERR_NO_QUERY', 'Query q wajib diisi');

  const limitRaw = Number(req.query.limit || 12);
  const limit = Math.max(1, Math.min(25, isFinite(limitRaw) ? limitRaw : 12));

  try {
    const stdout = await runYtDlp(
      [
        `ytsearch${limit}:${q}`,
        '--dump-single-json',
        '--flat-playlist',
        '--no-warnings',
        '--skip-download',
        '--no-playlist'
      ],
      SEARCH_TIMEOUT_MS
    );

    const parsed = parseJsonSafe(stdout, 'Search yt-dlp');
    const entries = Array.isArray(parsed.entries) ? parsed.entries : (parsed.id ? [parsed] : []);
    const items = entries.filter(e => e && e.id).map(normalizeSearchEntry);

    return res.json({
      success: true,
      query: q,
      count: items.length,
      items
    });
  } catch (err) {
    const isTimeout = err.killed || /timeout/i.test(err.message || '');
    return errorJson(res,
      isTimeout ? 504 : 500,
      isTimeout ? 'ERR_YTDLP_TIMEOUT' : 'ERR_INTERNAL',
      isTimeout ? 'Pencarian timeout' : 'Gagal mencari di YouTube',
      { error: err.message, query: q }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/stream (v6.0 — kontrak sama)
   ════════════════════════════════════════════════ */
router.get('/stream', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return errorJson(res, 400, 'ERR_NO_QUERY', 'Query q wajib diisi');

  const forceRefresh = req.query.force === '1';
  const cacheKey = hashQuery(q.toLowerCase());

  try {
    let videoId = null;
    if (!forceRefresh) {
      const cached = cacheGet(streamCache, cacheKey);
      if (cached) videoId = cached.videoId;
    }

    if (!videoId) {
      const searchTerm = `${q} audio`;
      const stdout = await runYtDlp(
        [
          `ytsearch1:${searchTerm}`,
          '--dump-single-json',
          '--flat-playlist',
          '--no-warnings',
          '--skip-download',
          '--no-playlist'
        ],
        SEARCH_TIMEOUT_MS
      );

      const parsed = parseJsonSafe(stdout, 'Search ytsearch1');
      const entries = Array.isArray(parsed.entries) ? parsed.entries : (parsed.id ? [parsed] : []);
      const first = entries.find(e => e && e.id);

      if (!first) {
        return errorJson(res, 404, 'ERR_NO_RESULTS',
          `Lagu tidak ditemukan di YouTube: "${q}"`,
          { query: q }
        );
      }

      videoId = String(first.id);
      cacheSet(streamCache, cacheKey, {
        videoId,
        expiresAt: Date.now() + STREAM_TTL_MS
      });
    }

    let meta;
    try {
      meta = await resolveMeta(videoId);
    } catch (e) {
      meta = {
        id: videoId,
        videoId,
        name: q,
        artist: 'YouTube',
        album: '',
        artwork: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        artworkSmall: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
        durationMs: 0,
        uri: `https://www.youtube.com/watch?v=${videoId}`
      };
    }

    let diag = {};
    try {
      const entry = await resolveAudioUrl(videoId);
      diag = {
        itag: entry.formatId || '',
        client: entry.client || '',
        resolver: entry.source || '',
        urlExpireInSec: parseUrlExpiry(entry.url),
        hasN: entry.hasN || false,
        nSolved: entry.nSolved || false
      };
    } catch (e) {
      if (DEBUG) console.warn('[stream] resolveAudioUrl pre-flight gagal:', e.message);
    }

    return res.json({
      success: true,
      videoId,
      title: meta.name,
      artist: meta.artist,
      duration: Math.round((meta.durationMs || 0) / 1000),
      thumbnail: meta.artwork,
      artwork: meta.artwork,
      audioUrl: buildAudioProxyUrl(req, videoId),
      source: 'youtube',
      ...diag
    });
  } catch (err) {
    const isTimeout = err.killed || /timeout/i.test(err.message || '');
    return errorJson(res,
      isTimeout ? 504 : 500,
      isTimeout ? 'ERR_YTDLP_TIMEOUT' : 'ERR_INTERNAL',
      isTimeout ? 'Resolve stream timeout' : 'Gagal resolve stream YouTube',
      { error: err.message, query: q }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/diag?id=VIDEO_ID (v6.0)
   ════════════════════════════════════════════════ */
router.get('/diag', async (req, res) => {
  const videoId = String(req.query.id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    return errorJson(res, 400, 'ERR_RANGE_INVALID', 'Parameter id tidak valid');
  }

  const started = Date.now();
  const result = {
    success: true,
    videoId,
    version: '6.0',
    resolverChain: ['innertube', 'ytdlp'],
    innertube: {
      enabled: INNERTUBE_ENABLED,
      client: 'ANDROID_VR',
      clientVersion: INNERTUBE_CLIENT_VERSION
    },
    throttleFix: {
      jsRuntimes: JS_RUNTIMES,
      remoteComponents: REMOTE_COMPONENTS || '(disabled)',
      playerClients: PLAYER_CLIENT_CHAIN,
      audioFormat: AUDIO_FORMAT_SELECTOR,
      cacheDir: YTDLP_CACHE_DIR
    },
    resolved: null,
    probe: null,
    verdict: 'unknown',
    hint: ''
  };

  try {
    const entry = await resolveAudioUrl(videoId, { forceFresh: true });
    result.resolved = {
      source: entry.source,
      client: entry.client,
      itag: entry.formatId,
      mimeType: entry.mimeType || '',
      bitrate: entry.bitrate || 0,
      host: (() => { try { return new URL(entry.url).host; } catch { return '?'; } })(),
      expireInSec: parseUrlExpiry(entry.url),
      hasN: entry.hasN,
      nSolved: entry.nSolved,
      nLength: entry.nLength
    };

    const probeStart = Date.now();
    let bytesRead = 0;
    let status = 0;
    let contentRange = '';
    let contentLength = '';

    try {
      const probeUA = entry.source === 'innertube' ? INNERTUBE_UA : UA;
      const r = await axios.get(entry.url, {
        responseType: 'stream',
        headers: { 'User-Agent': probeUA, 'Accept': '*/*', 'Range': 'bytes=0-262143', 'Accept-Encoding': 'identity' },
        timeout: 8000,
        maxRedirects: 5,
        validateStatus: s => s >= 200 && s < 400
      });
      status = r.status;
      contentRange = r.headers['content-range'] || '';
      contentLength = r.headers['content-length'] || '';

      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { r.data.destroy(); } catch {} resolve(); }, 7000);
        r.data.on('data', (chunk) => { bytesRead += chunk.length; });
        r.data.on('end', () => { clearTimeout(timer); resolve(); });
        r.data.on('error', () => { clearTimeout(timer); resolve(); });
      });
    } catch (e) {
      result.probe = { error: e.message };
    }

    const elapsed = Math.max(1, Date.now() - probeStart);
    const kbps = Math.round((bytesRead / 1024) / (elapsed / 1000));

    if (result.probe && !result.probe.error) {
      result.probe = { status, contentRange, contentLength, bytesRead, elapsedMs: elapsed, kbps };
    } else if (!result.probe) {
      result.probe = { status, contentRange, contentLength, bytesRead, elapsedMs: elapsed, kbps };
    }

    if (bytesRead < 65536) {
      result.verdict = 'throttled';
      if (result.resolved && result.resolved.hasN && !result.resolved.nSolved) {
        result.hint = 'Parameter n ada di URL tapi kemungkinan belum terpecahkan (nSolved=false).';
      } else {
        result.hint = 'Throughput < 64 KB — throttle belum teratasi. Cek yt-dlp --version, JS runtime, dan akses GitHub untuk ejs:github.';
      }
    } else if (kbps < 60) {
      result.verdict = 'slow';
      result.hint = 'Throughput < 60 KB/s — masih bisa jalan tapi berpotensi buffering.';
    } else {
      result.verdict = 'ok';
      result.hint = 'Throughput sehat — audio seharusnya jalan full song tanpa terpotong.';
    }
  } catch (e) {
    result.success = false;
    result.verdict = 'failed';
    result.error = e.message;
    result.hint = 'Resolve URL gagal. Cek /health untuk status yt-dlp dan JS runtime.';
  }

  result.totalMs = Date.now() - started;
  return res.json(result);
});

/* ════════════════════════════════════════════════
   GET /api/youtube/audio?id=VIDEO_ID (v6.0)
   ════════════════════════════════════════════════ */
router.get('/audio', async (req, res) => {
  const videoId = String(req.query.id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    return errorJson(res, 400, 'ERR_RANGE_INVALID', 'Parameter id tidak valid', { videoId });
  }

  let upstreamStream = null;
  let clientClosed = false;

  res.on('close', () => {
    clientClosed = true;
    if (!res.writableEnded && upstreamStream) {
      try { upstreamStream.destroy(); } catch {}
    }
  });

  try {
    let entry;
    try {
      entry = await resolveAudioUrl(videoId);
    } catch (e1) {
      entry = await resolveAudioUrl(videoId, { forceFresh: true, skipInnertube: true });
    }

    const uaFor = (e) => (e && e.source === 'innertube') ? INNERTUBE_UA : UA;

    let totalLength = cacheGet(lengthCache, videoId)?.length || null;
    if (!totalLength) {
      totalLength = await probeContentLength(entry.url, uaFor(entry));
      if (totalLength) {
        cacheSet(lengthCache, videoId, {
          length: totalLength,
          expiresAt: Date.now() + LENGTH_TTL_MS
        });
      }
    }

    const browserRange = parseBrowserRange(req.headers.range);
    let negotiation = negotiateRange(browserRange, totalLength);

    if (negotiation.invalid) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${negotiation.totalLength}`);
      return res.json({
        success: false,
        code: 'ERR_RANGE_INVALID',
        message: `Range out of bounds: ${req.headers.range} (total: ${negotiation.totalLength})`
      });
    }

    const MAX_ATTEMPTS = 3;
    let attempt = 0;
    let upstream = null;
    let usedEntry = entry;
    let lastErr = null;

    while (attempt < MAX_ATTEMPTS) {
      attempt++;

      let upstreamRange = negotiation.upstreamRange;
      if (usedEntry.source === 'innertube') {
        const maxBytes = Math.max(1, INNERTUBE_MAX_RANGE_BYTES);
        if (upstreamRange) {
          upstreamRange = capRangeForInnertube(upstreamRange, maxBytes, totalLength);
        } else {
          const end = totalLength && totalLength > 0
            ? Math.min(totalLength - 1, maxBytes - 1)
            : maxBytes - 1;
          upstreamRange = `bytes=0-${Math.max(0, end)}`;
        }
      }

      const headers = {
        'User-Agent': uaFor(usedEntry),
        'Accept': '*/*',
        'Accept-Encoding': 'identity'
      };
      if (upstreamRange) headers['Range'] = upstreamRange;

      try {
        upstream = await axios.get(usedEntry.url, {
          responseType: 'stream',
          headers,
          timeout: UPSTREAM_TIMEOUT,
          maxRedirects: 5,
          validateStatus: s => s >= 200 && s < 400
        });
        break;
      } catch (err) {
        lastErr = err;
        const st = err.response?.status;

        if (st === 403 || st === 410 || st === 404) {
          if (DEBUG) console.warn(`[audio] CDN ${st} (attempt ${attempt}) → fresh URL + client berikutnya`);

          const nextIdx = (usedEntry.source === 'innertube')
            ? 0
            : (usedEntry.clientIndex + 1) % PLAYER_CLIENT_CHAIN.length;

          urlCache.delete(videoId);
          lengthCache.delete(videoId);

          try {
            usedEntry = await resolveAudioUrl(videoId, {
              forceFresh: true,
              clientIndex: nextIdx,
              skipInnertube: true
            });
          } catch (e2) {
            if (DEBUG) console.warn('[audio] resolve ulang gagal:', e2.message);
            break;
          }

          totalLength = await probeContentLength(usedEntry.url, uaFor(usedEntry));
          if (totalLength) {
            cacheSet(lengthCache, videoId, {
              length: totalLength,
              expiresAt: Date.now() + LENGTH_TTL_MS
            });
          }
          negotiation = negotiateRange(browserRange, totalLength);
          continue;
        }
        throw err;
      }
    }

    if (!upstream) {
      return errorJson(res, 502, 'ERR_CDN_REJECTED',
        'CDN YouTube menolak permintaan audio',
        { error: lastErr?.message, videoId, attempts: attempt }
      );
    }

    upstreamStream = upstream.data;

    res.status(upstream.status);

    const forwardHeaders = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'etag',
      'last-modified',
      'cache-control'
    ];
    for (const h of forwardHeaders) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
    if (!res.getHeader('content-type')) res.setHeader('Content-Type', 'audio/mp4');

    upstreamStream.on('error', (e) => {
      if (DEBUG) console.warn('[audio] stream error:', e.message);
      if (!res.headersSent) res.status(502);
      try { res.end(); } catch {}
    });

    upstreamStream.pipe(res);
  } catch (err) {
    if (upstreamStream) {
      try { upstreamStream.destroy(); } catch {}
    }

    if (clientClosed || res.headersSent) {
      try { res.end(); } catch {}
      return;
    }

    const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || err.killed;
    const status = isTimeout ? 504 : 502;

    return errorJson(res, status,
      isTimeout ? 'ERR_YTDLP_TIMEOUT' : 'ERR_CDN_REJECTED',
      isTimeout ? 'Timeout saat streaming audio' : 'Gagal streaming audio dari YouTube',
      { error: err.message, videoId }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/lyrics?q= (v5.1 — tidak berubah)
   ════════════════════════════════════════════════ */
router.get('/lyrics', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return errorJson(res, 400, 'ERR_NO_QUERY', 'Query q wajib diisi');

  const cacheKey = hashQuery(q.toLowerCase());
  const cached = cacheGet(lyricsCache, cacheKey);
  if (cached) return res.json(cached.data);

  try {
    const response = await axios.get('https://lrclib.net/api/search', {
      params: { q },
      timeout: LYRICS_TIMEOUT_MS,
      headers: { 'User-Agent': LRCLIB_UA }
    });

    const results = Array.isArray(response.data) ? response.data : [];
    const best = results.find(r => r.syncedLyrics) || results[0] || null;

    const payload = {
      success: true,
      query: q,
      count: results.length,
      lyrics: best ? {
        id: best.id,
        trackName: best.trackName || '',
        artistName: best.artistName || '',
        albumName: best.albumName || '',
        duration: best.duration || 0,
        syncedLyrics: best.syncedLyrics || '',
        plainLyrics: best.plainLyrics || ''
      } : null
    };

    cacheSet(lyricsCache, cacheKey, {
      data: payload,
      expiresAt: Date.now() + LYRICS_TTL_MS
    });

    return res.json(payload);
  } catch (err) {
    const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT';
    return errorJson(res,
      isTimeout ? 504 : 502,
      'ERR_LYRICS_FAILED',
      isTimeout ? 'LRCLIB timeout' : 'Gagal mengambil lirik dari LRCLIB',
      { error: err.message, query: q }
    );
  }
});

/* ════════════════════════════════════════════════
   CATCH-ALL 404 (v5.1 — tidak berubah)
   ════════════════════════════════════════════════ */
router.use((req, res) => {
  errorJson(res, 404, 'ERR_NOT_FOUND',
    'Endpoint YouTube tidak ditemukan',
    {
      method: req.method,
      path: req.originalUrl,
      availableEndpoints: [
        'GET /api/youtube/health',
        'GET /api/youtube/diag?id=VIDEO_ID',
        'GET /api/youtube/search?q=&limit=',
        'GET /api/youtube/stream?q=',
        'GET /api/youtube/audio?id=VIDEO_ID',
        'GET /api/youtube/lyrics?q='
      ]
    }
  );
});

module.exports = router;────────────────────────────────────────────────────────────────
   CHANGELOG v5.1 (di atas v5.0 — fokus ">1 menit" 100% andal)
   ────────────────────────────────────────────────────────────────
   🔧 FIX #1 — `--no-js-runtimes` sebelum mendaftarkan runtime.
      Memaksa prioritas: Node (process.execPath) didaftarkan lebih
      dulu, deno sebagai fallback. Menghindari deno rusak memblokir
      Node yang dijamin tersedia.
   🔧 FIX #2 — `--cache-dir /tmp/yt-dlp-cache` eksplisit untuk
      komponen EJS. Direktori home container sering tidak writable.
   🔧 FIX #3 — `player_client` default + `web_embedded` sebagai
      fallback. Chain: android_vr → web_safari → web_embedded → web.
   🔧 FIX #4 — Retry 1x per client pada error non-403 di
      resolveAudioUrl (backoff 300ms). Error 403 tetap langsung
      lanjut ke client berikutnya.
   🔧 FIX #5 — `/diag` melaporkan `hasN` dan `nSolved` untuk
      membedakan throttle karena n-challenge vs faktor lain.
   🔧 FIX #6 — `runYtDlp` tier-1 modern juga menerima `cacheDir`
      eksplisit; tier-3 (legacy) tidak menyertakan `--js-runtimes`.
   ────────────────────────────────────────────────────────────────
   KONTRAK RESPONSE TETAP SAMA dengan v5.0 — tidak ada breaking
   change untuk frontend v5.1.
   ================================================================ */
'use strict';

const express = require('express');
const axios = require('axios');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const router = express.Router();

/* ────────────────────────────────────────────────
   CONFIG DASAR
   ──────────────────────────────────────────────── */
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
const BACKEND_BASE_URL = (process.env.BACKEND_BASE_URL || '').replace(/\/+$/, '');
const DEBUG = process.env.YTDLP_DEBUG === '1';

const SEARCH_TIMEOUT_MS = Number(process.env.YTDLP_SEARCH_TIMEOUT_MS || 30000);
const META_TIMEOUT_MS   = Number(process.env.YTDLP_META_TIMEOUT_MS   || 25000);
const URL_TIMEOUT_MS    = Number(process.env.YTDLP_URL_TIMEOUT_MS    || 22000);
const UPSTREAM_TIMEOUT  = Number(process.env.YTDLP_UPSTREAM_TIMEOUT_MS || 30000);
const HEAD_TIMEOUT_MS   = Number(process.env.YTDLP_HEAD_TIMEOUT_MS   || 8000);
const LYRICS_TIMEOUT_MS = Number(process.env.YTDLP_LYRICS_TIMEOUT_MS || 10000);

const URL_TTL_MS    = Number(process.env.YTDLP_URL_TTL_MS    || 25 * 60 * 1000);
const META_TTL_MS   = Number(process.env.YTDLP_META_TTL_MS   || 30 * 60 * 1000);
const STREAM_TTL_MS = Number(process.env.YTDLP_STREAM_TTL_MS || 20 * 60 * 1000);
const LYRICS_TTL_MS = Number(process.env.YTDLP_LYRICS_TTL_MS || 60 * 60 * 1000);
const LENGTH_TTL_MS = Number(process.env.YTDLP_LENGTH_TTL_MS || 60 * 60 * 1000);

const MAX_CACHE_ENTRIES = 200;
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.YTDLP_CONCURRENCY || 3)));

const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const LRCLIB_UA = 'IRGXYMODS/1.0 (https://irgxymods.my.id)';

/* ────────────────────────────────────────────────
   ★ ANTI-THROTTLE CONFIGURATION (v5.1)
   ──────────────────────────────────────────────── */
// Cache dir eksplisit — writable di /tmp untuk semua environment.
const YTDLP_CACHE_DIR = process.env.YTDLP_CACHE_DIR || '/tmp/yt-dlp-cache';
try {
  if (!fs.existsSync(YTDLP_CACHE_DIR)) {
    fs.mkdirSync(YTDLP_CACHE_DIR, { recursive: true });
  }
} catch (e) {
  // biarkan yt-dlp pakai default jika mkdir gagal
  if (DEBUG) console.warn('[init] gagal mkdir cache dir:', e.message);
}

// ★ FIX #1: urutan runtime eksplisit — Node dulu (dijamin ada),
// lalu deno sebagai fallback jika Node tidak tersedia (mis. build lain).
const JS_RUNTIMES = (() => {
  const env = process.env.YTDLP_JS_RUNTIMES;
  if (env !== undefined) {
    return env.split(',').map(s => s.trim()).filter(Boolean);
  }
  const list = [];
  if (process.execPath) list.push(`node:${process.execPath}`);
  list.push('deno');
  return list;
})();

const REMOTE_COMPONENTS = process.env.YTDLP_REMOTE_COMPONENTS !== undefined
  ? process.env.YTDLP_REMOTE_COMPONENTS.trim()
  : 'ejs:github';

// ★ FIX #3: web_embedded ditambahkan sebagai fallback yang direkomendasikan.
const PLAYER_CLIENT_CHAIN = (process.env.YTDLP_PLAYER_CLIENTS || 'android_vr,web_safari,web_embedded,web')
  .split(',').map(s => s.trim()).filter(Boolean);

const AUDIO_FORMAT_SELECTOR = process.env.YTDLP_AUDIO_FORMAT
  || '140/251/139/250/249/141/bestaudio[ext=m4a]/bestaudio';

const FORCE_IPV4 = process.env.YTDLP_FORCE_IPV4 === '1';

/* ────────────────────────────────────────────────
   CACHE MAPS
   ──────────────────────────────────────────────── */
const urlCache    = new Map();  // videoId -> { url, client, clientIndex, expiresAt, formatId, hasN }
const metaCache   = new Map();  // videoId -> { meta, expiresAt }
const streamCache = new Map();  // hashQuery -> { videoId, expiresAt }
const lyricsCache = new Map();  // hashQuery -> { data, expiresAt }
const lengthCache = new Map();  // videoId -> { length, expiresAt }

/* ────────────────────────────────────────────────
   LOW-LEVEL: semaphore + yt-dlp executor
   ──────────────────────────────────────────────── */
let _activeYtDlp = 0;
const _pendingQueue = [];

function acquireSlot() {
  return new Promise((resolve) => {
    if (_activeYtDlp < CONCURRENCY) {
      _activeYtDlp++;
      return resolve();
    }
    _pendingQueue.push(resolve);
  });
}

function releaseSlot() {
  _activeYtDlp = Math.max(0, _activeYtDlp - 1);
  const next = _pendingQueue.shift();
  if (next) {
    _activeYtDlp++;
    next();
  }
}

/* ────────────────────────────────────────────────
   ★ MODERN ARGS BUILDER (anti-throttle, v5.1)
   ──────────────────────────────────────────────── */
function buildModernArgs({ client = null, includeRemote = true, includeCacheDir = true } = {}) {
  const args = [];

  // ★ FIX #1: --no-js-runtimes dulu, lalu daftarkan runtime sesuai urutan.
  // Ini memastikan Node (process.execPath) diprioritaskan di atas deno.
  args.push('--no-js-runtimes');
  for (const rt of JS_RUNTIMES) {
    args.push('--js-runtimes', rt);
  }

  if (includeRemote && REMOTE_COMPONENTS) {
    args.push('--remote-components', REMOTE_COMPONENTS);
  }

  // ★ FIX #2: cache dir eksplisit untuk komponen EJS.
  if (includeCacheDir && YTDLP_CACHE_DIR) {
    args.push('--cache-dir', YTDLP_CACHE_DIR);
  }

  const clientStr = client || PLAYER_CLIENT_CHAIN.join(',');
  if (clientStr) {
    args.push('--extractor-args', `youtube:player_client=${clientStr}`);
  }

  if (FORCE_IPV4) args.push('--force-ipv4');

  return args;
}

/* ────────────────────────────────────────────────
   LOW-LEVEL: execFile yt-dlp (tanpa semaphore)
   ──────────────────────────────────────────────── */
function execYtDlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP_BIN,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 25 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || 'yt-dlp failed').trim();
          const e = new Error(msg);
          e.code = err.code;
          e.killed = err.killed;
          e.stderr = String(stderr || '');
          if (DEBUG) console.warn('[yt-dlp] fail:', msg.slice(0, 300));
          return reject(e);
        }
        if (DEBUG) {
          const hint = args.find(a => /^https?:\/\//.test(a) || a.startsWith('ytsearch')) || args[0];
          console.log('[yt-dlp] ok:', hint, stdout.length, 'bytes');
        }
        resolve(String(stdout));
      }
    );
  });
}

function isUnknownOptionError(msg) {
  return /no such option|unrecognized arguments|unknown option|error:\s*no such/i.test(String(msg || ''));
}

function isRemoteComponentError(msg) {
  return /remote.?component|ejs|challenge\s*solver|js\s*runtime/i.test(String(msg || ''));
}

/* ────────────────────────────────────────────────
   ★ runYtDlp — 3-tier fallback ladder (v5.1)
      Tier 1: modern + remote + cache dir (terbaik)
      Tier 2: modern tanpa remote (jika remote gagal)
      Tier 3: legacy args (yt-dlp lama tanpa flag modern)
   ──────────────────────────────────────────────── */
async function runYtDlp(baseArgs, timeoutMs, opts = {}) {
  const attempts = [];

  if (opts.modern !== false) {
    attempts.push([...buildModernArgs({
      client: opts.client,
      includeRemote: true,
      includeCacheDir: true
    }), ...baseArgs]);

    if (REMOTE_COMPONENTS) {
      attempts.push([...buildModernArgs({
        client: opts.client,
        includeRemote: false,
        includeCacheDir: true
      }), ...baseArgs]);
    }
  }
  // Tier 3: legacy — tanpa --no-js-runtimes, tanpa --remote-components.
  attempts.push(baseArgs);

  await acquireSlot();
  try {
    let lastErr = null;
    for (let i = 0; i < attempts.length; i++) {
      try {
        return await execYtDlp(attempts[i], timeoutMs);
      } catch (e) {
        lastErr = e;
        const argErr = isUnknownOptionError(e.message);
        const rcErr = isRemoteComponentError(e.message);
        if (!argErr && !rcErr) throw e; // error nyata → jangan retry
        if (DEBUG) console.warn(`[yt-dlp] tier ${i + 1} gagal (arg/remote), coba tier ${i + 2}`);
      }
    }
    throw lastErr;
  } finally {
    releaseSlot();
  }
}

/* ────────────────────────────────────────────────
   CACHE + UTILS
   ──────────────────────────────────────────────── */
function cacheGet(map, key) {
  const item = map.get(key);
  if (!item) return null;
  if (Date.now() > item.expiresAt) { map.delete(key); return null; }
  map.delete(key);
  map.set(key, item);
  return item;
}

function cacheSet(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHE_ENTRIES) {
    const k = map.keys().next().value;
    map.delete(k);
  }
}

function parseJsonSafe(text, label) {
  try { return JSON.parse(text); }
  catch { throw new Error(`${label}: JSON tidak valid`); }
}

function toMs(sec) {
  const n = Number(sec);
  if (!isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1000);
}

function sanitizeQuery(q) {
  return String(q || '')
    .replace(/[<>"'`\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function hashQuery(q) {
  let h = 0;
  for (let i = 0; i < q.length; i++) {
    h = ((h << 5) - h + q.charCodeAt(i)) | 0;
  }
  return String(h);
}

function pickThumbnail(info) {
  if (info && Array.isArray(info.thumbnails) && info.thumbnails.length) {
    const usable = info.thumbnails.filter(t => t && t.url);
    const mid = usable.find(t => (t.width || 0) <= 640) || usable[usable.length - 1];
    if (mid?.url) return mid.url;
  }
  if (info?.thumbnail) return info.thumbnail;
  if (info?.id) return `https://i.ytimg.com/vi/${info.id}/hqdefault.jpg`;
  return '';
}

function buildProxyBase(req) {
  if (BACKEND_BASE_URL) return BACKEND_BASE_URL;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

function buildAudioProxyUrl(req, videoId) {
  return `${buildProxyBase(req)}/api/youtube/audio?id=${encodeURIComponent(videoId)}`;
}

function normalizeSearchEntry(entry) {
  const id = String(entry.id || '');
  return {
    id,
    videoId: id,
    name: entry.title || 'Tanpa Judul',
    artist: entry.channel || entry.uploader || 'YouTube',
    album: '',
    artwork: pickThumbnail(entry),
    artworkSmall: id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : '',
    durationMs: toMs(entry.duration),
    uri: id ? `https://www.youtube.com/watch?v=${id}` : '',
    previewUrl: '',
    audioUrl: ''
  };
}

function errorJson(res, status, code, message, extra = {}) {
  return res.status(status).json({
    success: false,
    code,
    message,
    ...extra
  });
}

/* ────────────────────────────────────────────────
   RANGE PARSER
   ──────────────────────────────────────────────── */
function parseBrowserRange(rangeHeader) {
  if (!rangeHeader) return { type: 'none' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m) return { type: 'none' };

  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return { type: 'none' };

  if (!startStr && endStr) {
    const suffix = parseInt(endStr, 10);
    if (!isFinite(suffix) || suffix <= 0) return { type: 'none' };
    return { type: 'suffix', suffix };
  }

  const start = parseInt(startStr, 10);
  if (!isFinite(start) || start < 0) return { type: 'none' };

  if (endStr) {
    const end = parseInt(endStr, 10);
    if (!isFinite(end) || end < start) return { type: 'none' };
    return { type: 'closed', start, end };
  }

  return { type: 'open', start };
}

/* ────────────────────────────────────────────────
   ★ NEGOTIATE UPSTREAM RANGE (v5.1 — sama dengan v5.0)
   ──────────────────────────────────────────────── */
function negotiateRange(browserRange, totalLength) {
  if (!browserRange || browserRange.type === 'none') {
    return { upstreamRange: null, responseRange: null };
  }

  if (browserRange.type === 'closed') {
    let end = browserRange.end;
    if (totalLength && end >= totalLength) end = totalLength - 1;
    return {
      upstreamRange: `bytes=${browserRange.start}-${end}`,
      responseRange: totalLength ? `bytes ${browserRange.start}-${end}/${totalLength}` : null
    };
  }

  if (browserRange.type === 'open') {
    if (totalLength) {
      if (browserRange.start >= totalLength) {
        return { invalid: true, totalLength };
      }
      return {
        upstreamRange: `bytes=${browserRange.start}-${totalLength - 1}`,
        responseRange: `bytes ${browserRange.start}-${totalLength - 1}/${totalLength}`
      };
    }
    return {
      upstreamRange: `bytes=${browserRange.start}-`,
      responseRange: null
    };
  }

  if (browserRange.type === 'suffix') {
    if (!totalLength) {
      return { upstreamRange: null, responseRange: null };
    }
    const start = Math.max(0, totalLength - browserRange.suffix);
    return {
      upstreamRange: `bytes=${start}-${totalLength - 1}`,
      responseRange: `bytes ${start}-${totalLength - 1}/${totalLength}`
    };
  }

  return { upstreamRange: null, responseRange: null };
}

/* ────────────────────────────────────────────────
   METADATA RESOLVER
   ──────────────────────────────────────────────── */
async function resolveMeta(videoId) {
  const cached = cacheGet(metaCache, videoId);
  if (cached) return cached.meta;

  const stdout = await runYtDlp(
    [
      '--dump-single-json',
      '--no-warnings',
      '--skip-download',
      '--no-playlist',
      `https://www.youtube.com/watch?v=${videoId}`
    ],
    META_TIMEOUT_MS
  );

  const info = parseJsonSafe(stdout, 'Metadata yt-dlp');
  const meta = {
    id: videoId,
    videoId,
    name: info.title || 'Tanpa Judul',
    artist: info.uploader || info.channel || 'YouTube',
    album: info.album || '',
    artwork: pickThumbnail(info) || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    artworkSmall: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
    durationMs: toMs(info.duration),
    uri: `https://www.youtube.com/watch?v=${videoId}`
  };

  cacheSet(metaCache, videoId, { meta, expiresAt: Date.now() + META_TTL_MS });
  return meta;
}

/* ────────────────────────────────────────────────
   ★ AUDIO URL RESOLVER (v5.1)
   - Client fallback chain + retry 1x per client (FIX #4)
   - Mendeteksi apakah URL mengandung parameter n
   ──────────────────────────────────────────────── */
async function resolveAudioUrl(videoId, { forceFresh = false, clientIndex = 0 } = {}) {
  if (!forceFresh) {
    const cached = cacheGet(urlCache, videoId);
    if (cached) return cached;
  } else {
    urlCache.delete(videoId);
  }

  const clients = PLAYER_CLIENT_CHAIN.length ? PLAYER_CLIENT_CHAIN : ['android_vr'];
  let lastErr = null;

  for (let i = clientIndex; i < clients.length; i++) {
    const client = clients[i];

    // ★ FIX #4: retry 1x untuk error non-403 (jaringan sementara, timeout).
    for (let retry = 0; retry <= 1; retry++) {
      try {
        const stdout = await runYtDlp(
          [
            '-f', AUDIO_FORMAT_SELECTOR,
            '--print', '%(format_id)s',
            '--print', '%(url)s',
            '--no-warnings',
            '--no-playlist',
            `https://www.youtube.com/watch?v=${videoId}`
          ],
          URL_TIMEOUT_MS,
          { client }
        );

        const lines = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        const url = lines.find(l => /^https?:\/\//.test(l)) || '';
        if (!url) throw new Error('yt-dlp tidak mengembalikan URL audio');

        const formatId = lines.find(l => l !== url) || '';

        // Deteksi parameter n di URL (indikator throttle signature).
        let hasN = false;
        let nLength = 0;
        try {
          const u = new URL(url);
          const nParam = u.searchParams.get('n');
          if (nParam) {
            hasN = true;
            nLength = nParam.length;
          }
        } catch {}

        const entry = {
          url,
          client,
          clientIndex: i,
          formatId,
          hasN,
          nLength,
          // URL dengan n yang sudah terpecahkan biasanya panjang (>20 char).
          // Ini heuristik, bukan kepastian absolut.
          nSolved: hasN && nLength > 20,
          expiresAt: Date.now() + URL_TTL_MS
        };
        cacheSet(urlCache, videoId, entry);
        if (DEBUG) {
          console.log(`[resolveAudioUrl] ${videoId} → client=${client} itag=${formatId} hasN=${hasN} nLen=${nLength}`);
        }
        return entry;
      } catch (e) {
        lastErr = e;
        if (DEBUG) console.warn(`[resolveAudioUrl] client=${client} retry=${retry} gagal:`, e.message.slice(0, 160));

        // 403 → langsung lanjut client berikutnya (tidak retry).
        const is403 = /403|forbidden/i.test(e.message || '');
        if (is403) break;

        // Error lain (timeout, jaringan) → retry 1x dengan backoff singkat.
        if (retry === 0) {
          await new Promise(r => setTimeout(r, 300));
        }
      }
    }
  }

  throw lastErr || new Error('Gagal resolve URL audio');
}

/* ────────────────────────────────────────────────
   ★ CONTENT-LENGTH PROBE (v5.1 — sama dengan v5.0)
   ──────────────────────────────────────────────── */
async function probeContentLength(audioUrl) {
  try {
    const res = await axios.head(audioUrl, {
      headers: { 'User-Agent': UA, 'Accept': '*/*' },
      timeout: HEAD_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: s => s >= 200 && s < 400
    });
    const cl = parseInt(res.headers['content-length'] || '0', 10);
    if (isFinite(cl) && cl > 0) return cl;
  } catch (e) {
    if (DEBUG) console.warn('[probe HEAD] gagal:', e.message);
  }

  try {
    const res = await axios.get(audioUrl, {
      headers: { 'User-Agent': UA, 'Accept': '*/*', 'Range': 'bytes=0-0' },
      responseType: 'stream',
      timeout: HEAD_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: s => s === 206 || s === 200
    });
    try { res.data.destroy(); } catch {}

    if (res.status === 206) {
      const cr = res.headers['content-range'] || '';
      const m = /\/(\d+)\s*$/.exec(cr);
      if (m) return parseInt(m[1], 10);
    }
    const cl = parseInt(res.headers['content-length'] || '0', 10);
    if (isFinite(cl) && cl > 0) return cl;
  } catch (e) {
    if (DEBUG) console.warn('[probe Range 0-0] gagal:', e.message);
  }

  return null;
}

/* ────────────────────────────────────────────────
   URL EXPIRE PARSER
   ──────────────────────────────────────────────── */
function parseUrlExpiry(url) {
  try {
    const u = new URL(url);
    const exp = u.searchParams.get('expire');
    if (!exp) return null;
    const sec = parseInt(exp, 16);
    if (!isFinite(sec)) return null;
    return Math.max(0, sec - Math.floor(Date.now() / 1000));
  } catch { return null; }
}

/* ════════════════════════════════════════════════
   GET /api/youtube/health (v5.1)
   ════════════════════════════════════════════════ */
router.get('/health', async (req, res) => {
  try {
    const version = (await runYtDlp(['--version'], 8000, { modern: false })).trim();
    return res.json({
      success: true,
      version: '5.1',
      ytdlp: version,
      backendBase: buildProxyBase(req),
      concurrency: CONCURRENCY,
      cache: {
        urls: urlCache.size,
        meta: metaCache.size,
        streams: streamCache.size,
        lyrics: lyricsCache.size,
        lengths: lengthCache.size
      },
      env: {
        ytdlpPath: YTDLP_BIN,
        backendBaseUrl: BACKEND_BASE_URL || '(auto)',
        debug: DEBUG,
        forceIpv4: FORCE_IPV4,
        cacheDir: YTDLP_CACHE_DIR
      },
      throttleFix: {
        enabled: JS_RUNTIMES.length > 0 && REMOTE_COMPONENTS !== '',
        jsRuntimes: JS_RUNTIMES,
        remoteComponents: REMOTE_COMPONENTS || '(disabled)',
        playerClients: PLAYER_CLIENT_CHAIN,
        audioFormat: AUDIO_FORMAT_SELECTOR,
        note: 'Jika throttleFix.enabled=false, audio akan terpotong ~1 menit'
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return errorJson(res, 500, 'ERR_YTDLP_MISSING',
      'yt-dlp tidak tersedia atau gagal dijalankan',
      {
        error: err.message,
        hint: 'Termux: pkg install python ffmpeg && pip install -U "yt-dlp[default]" | Ubuntu/Debian: sudo apt install -y python3 ffmpeg && sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp'
      }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/search (v5.1 — sama dengan v5.0)
   ════════════════════════════════════════════════ */
router.get('/search', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return errorJson(res, 400, 'ERR_NO_QUERY', 'Query q wajib diisi');

  const limitRaw = Number(req.query.limit || 12);
  const limit = Math.max(1, Math.min(25, isFinite(limitRaw) ? limitRaw : 12));

  try {
    const stdout = await runYtDlp(
      [
        `ytsearch${limit}:${q}`,
        '--dump-single-json',
        '--flat-playlist',
        '--no-warnings',
        '--skip-download',
        '--no-playlist'
      ],
      SEARCH_TIMEOUT_MS
    );

    const parsed = parseJsonSafe(stdout, 'Search yt-dlp');
    const entries = Array.isArray(parsed.entries) ? parsed.entries : (parsed.id ? [parsed] : []);
    const items = entries.filter(e => e && e.id).map(normalizeSearchEntry);

    return res.json({
      success: true,
      query: q,
      count: items.length,
      items
    });
  } catch (err) {
    const isTimeout = err.killed || /timeout/i.test(err.message || '');
    return errorJson(res,
      isTimeout ? 504 : 500,
      isTimeout ? 'ERR_YTDLP_TIMEOUT' : 'ERR_INTERNAL',
      isTimeout ? 'Pencarian timeout' : 'Gagal mencari di YouTube',
      { error: err.message, query: q }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/stream (v5.1 — kontrak sama)
   ════════════════════════════════════════════════ */
router.get('/stream', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return errorJson(res, 400, 'ERR_NO_QUERY', 'Query q wajib diisi');

  const forceRefresh = req.query.force === '1';
  const cacheKey = hashQuery(q.toLowerCase());

  try {
    let videoId = null;
    if (!forceRefresh) {
      const cached = cacheGet(streamCache, cacheKey);
      if (cached) videoId = cached.videoId;
    }

    if (!videoId) {
      const searchTerm = `${q} audio`;
      const stdout = await runYtDlp(
        [
          `ytsearch1:${searchTerm}`,
          '--dump-single-json',
          '--flat-playlist',
          '--no-warnings',
          '--skip-download',
          '--no-playlist'
        ],
        SEARCH_TIMEOUT_MS
      );

      const parsed = parseJsonSafe(stdout, 'Search ytsearch1');
      const entries = Array.isArray(parsed.entries) ? parsed.entries : (parsed.id ? [parsed] : []);
      const first = entries.find(e => e && e.id);

      if (!first) {
        return errorJson(res, 404, 'ERR_NO_RESULTS',
          `Lagu tidak ditemukan di YouTube: "${q}"`,
          { query: q }
        );
      }

      videoId = String(first.id);
      cacheSet(streamCache, cacheKey, {
        videoId,
        expiresAt: Date.now() + STREAM_TTL_MS
      });
    }

    let meta;
    try {
      meta = await resolveMeta(videoId);
    } catch (e) {
      meta = {
        id: videoId,
        videoId,
        name: q,
        artist: 'YouTube',
        album: '',
        artwork: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        artworkSmall: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
        durationMs: 0,
        uri: `https://www.youtube.com/watch?v=${videoId}`
      };
    }

    let diag = {};
    try {
      const entry = await resolveAudioUrl(videoId);
      diag = {
        itag: entry.formatId || '',
        client: entry.client || '',
        urlExpireInSec: parseUrlExpiry(entry.url),
        hasN: entry.hasN || false,
        nSolved: entry.nSolved || false
      };
    } catch (e) {
      if (DEBUG) console.warn('[stream] resolveAudioUrl pre-flight gagal:', e.message);
    }

    return res.json({
      success: true,
      videoId,
      title: meta.name,
      artist: meta.artist,
      duration: Math.round((meta.durationMs || 0) / 1000),
      thumbnail: meta.artwork,
      artwork: meta.artwork,
      audioUrl: buildAudioProxyUrl(req, videoId),
      source: 'youtube',
      ...diag
    });
  } catch (err) {
    const isTimeout = err.killed || /timeout/i.test(err.message || '');
    return errorJson(res,
      isTimeout ? 504 : 500,
      isTimeout ? 'ERR_YTDLP_TIMEOUT' : 'ERR_INTERNAL',
      isTimeout ? 'Resolve stream timeout' : 'Gagal resolve stream YouTube',
      { error: err.message, query: q }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/diag?id=VIDEO_ID (v5.1)
   + hasN / nSolved untuk diagnosis throttle yang lebih akurat.
   ════════════════════════════════════════════════ */
router.get('/diag', async (req, res) => {
  const videoId = String(req.query.id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    return errorJson(res, 400, 'ERR_RANGE_INVALID', 'Parameter id tidak valid');
  }

  const started = Date.now();
  const result = {
    success: true,
    videoId,
    version: '5.1',
    throttleFix: {
      jsRuntimes: JS_RUNTIMES,
      remoteComponents: REMOTE_COMPONENTS || '(disabled)',
      playerClients: PLAYER_CLIENT_CHAIN,
      audioFormat: AUDIO_FORMAT_SELECTOR,
      cacheDir: YTDLP_CACHE_DIR
    },
    resolved: null,
    probe: null,
    verdict: 'unknown',
    hint: ''
  };

  try {
    const entry = await resolveAudioUrl(videoId, { forceFresh: true });
    result.resolved = {
      client: entry.client,
      itag: entry.formatId,
      host: (() => { try { return new URL(entry.url).host; } catch { return '?'; } })(),
      expireInSec: parseUrlExpiry(entry.url),
      hasN: entry.hasN,
      nSolved: entry.nSolved,
      nLength: entry.nLength
    };

    const probeStart = Date.now();
    let bytesRead = 0;
    let status = 0;
    let contentRange = '';
    let contentLength = '';

    try {
      const r = await axios.get(entry.url, {
        responseType: 'stream',
        headers: { 'User-Agent': UA, 'Accept': '*/*', 'Range': 'bytes=0-262143', 'Accept-Encoding': 'identity' },
        timeout: 8000,
        maxRedirects: 5,
        validateStatus: s => s >= 200 && s < 400
      });
      status = r.status;
      contentRange = r.headers['content-range'] || '';
      contentLength = r.headers['content-length'] || '';

      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { r.data.destroy(); } catch {} resolve(); }, 7000);
        r.data.on('data', (chunk) => { bytesRead += chunk.length; });
        r.data.on('end', () => { clearTimeout(timer); resolve(); });
        r.data.on('error', () => { clearTimeout(timer); resolve(); });
      });
    } catch (e) {
      result.probe = { error: e.message };
    }

    const elapsed = Math.max(1, Date.now() - probeStart);
    const kbps = Math.round((bytesRead / 1024) / (elapsed / 1000));

    if (result.probe && !result.probe.error) {
      result.probe = { status, contentRange, contentLength, bytesRead, elapsedMs: elapsed, kbps };
    } else if (!result.probe) {
      result.probe = { status, contentRange, contentLength, bytesRead, elapsedMs: elapsed, kbps };
    }

    // ★ FIX #5: verdict lebih informatif berdasarkan hasN/nSolved.
    if (bytesRead < 65536) {
      result.verdict = 'throttled';
      if (result.resolved && result.resolved.hasN && !result.resolved.nSolved) {
        result.hint = 'Parameter n ada di URL tapi kemungkinan belum terpecahkan (nSolved=false). Pastikan yt-dlp >= 2025.11.12 + JS runtime (node/deno) + ejs:github bisa di-fetch.';
      } else {
        result.hint = 'Throughput < 64 KB — throttle belum teratasi. Cek yt-dlp --version, JS runtime, dan akses ke GitHub untuk ejs:github.';
      }
    } else if (kbps < 60) {
      result.verdict = 'slow';
      result.hint = 'Throughput < 60 KB/s — masih bisa jalan tapi berpotensi buffering.';
    } else {
      result.verdict = 'ok';
      result.hint = 'Throughput sehat — audio seharusnya jalan full song tanpa terpotong.';
    }
  } catch (e) {
    result.success = false;
    result.verdict = 'failed';
    result.error = e.message;
    result.hint = 'Resolve URL gagal. Cek /health untuk status yt-dlp dan JS runtime.';
  }

  result.totalMs = Date.now() - started;
  return res.json(result);
});

/* ════════════════════════════════════════════════
   GET /api/youtube/audio?id=VIDEO_ID (v5.1)
   ════════════════════════════════════════════════ */
router.get('/audio', async (req, res) => {
  const videoId = String(req.query.id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    return errorJson(res, 400, 'ERR_RANGE_INVALID', 'Parameter id tidak valid', { videoId });
  }

  let upstreamStream = null;
  let clientClosed = false;

  res.on('close', () => {
    clientClosed = true;
    if (!res.writableEnded && upstreamStream) {
      try { upstreamStream.destroy(); } catch {}
    }
  });

  try {
    let entry;
    try {
      entry = await resolveAudioUrl(videoId);
    } catch (e1) {
      entry = await resolveAudioUrl(videoId, { forceFresh: true });
    }

    let totalLength = cacheGet(lengthCache, videoId)?.length || null;
    if (!totalLength) {
      totalLength = await probeContentLength(entry.url);
      if (totalLength) {
        cacheSet(lengthCache, videoId, {
          length: totalLength,
          expiresAt: Date.now() + LENGTH_TTL_MS
        });
      }
    }

    const browserRange = parseBrowserRange(req.headers.range);
    const negotiation = negotiateRange(browserRange, totalLength);

    if (negotiation.invalid) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${negotiation.totalLength}`);
      return res.json({
        success: false,
        code: 'ERR_RANGE_INVALID',
        message: `Range out of bounds: ${req.headers.range} (total: ${negotiation.totalLength})`
      });
    }

    const MAX_ATTEMPTS = 3;
    let attempt = 0;
    let upstream = null;
    let usedEntry = entry;
    let lastErr = null;

    while (attempt < MAX_ATTEMPTS) {
      attempt++;

      const headers = {
        'User-Agent': UA,
        'Accept': '*/*',
        'Accept-Encoding': 'identity'
      };
      if (negotiation.upstreamRange) headers['Range'] = negotiation.upstreamRange;

      try {
        upstream = await axios.get(usedEntry.url, {
          responseType: 'stream',
          headers,
          timeout: UPSTREAM_TIMEOUT,
          maxRedirects: 5,
          validateStatus: s => s >= 200 && s < 400
        });
        break;
      } catch (err) {
        lastErr = err;
        const st = err.response?.status;

        if (st === 403 || st === 410 || st === 404) {
          if (DEBUG) console.warn(`[audio] CDN ${st} (attempt ${attempt}) → fresh URL + client berikutnya`);

          const nextIdx = (usedEntry.clientIndex + 1) % PLAYER_CLIENT_CHAIN.length;
          urlCache.delete(videoId);
          lengthCache.delete(videoId);

          try {
            usedEntry = await resolveAudioUrl(videoId, { forceFresh: true, clientIndex: nextIdx });
          } catch (e2) {
            if (DEBUG) console.warn('[audio] resolve ulang gagal:', e2.message);
            break;
          }

          totalLength = await probeContentLength(usedEntry.url);
          if (totalLength) {
            cacheSet(lengthCache, videoId, { length: totalLength, expiresAt: Date.now() + LENGTH_TTL_MS });
          }
          continue;
        }
        throw err;
      }
    }

    if (!upstream) {
      return errorJson(res, 502, 'ERR_CDN_REJECTED',
        'CDN YouTube menolak permintaan audio',
        { error: lastErr?.message, videoId, attempts: attempt }
      );
    }

    upstreamStream = upstream.data;

    res.status(upstream.status);

    const forwardHeaders = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'etag',
      'last-modified',
      'cache-control'
    ];
    for (const h of forwardHeaders) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
    if (!res.getHeader('content-type')) res.setHeader('Content-Type', 'audio/mp4');

    upstreamStream.on('error', (e) => {
      if (DEBUG) console.warn('[audio] stream error:', e.message);
      if (!res.headersSent) res.status(502);
      try { res.end(); } catch {}
    });

    upstreamStream.pipe(res);
  } catch (err) {
    if (upstreamStream) {
      try { upstreamStream.destroy(); } catch {}
    }

    if (clientClosed || res.headersSent) {
      try { res.end(); } catch {}
      return;
    }

    const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || err.killed;
    const status = isTimeout ? 504 : 502;

    return errorJson(res, status,
      isTimeout ? 'ERR_YTDLP_TIMEOUT' : 'ERR_CDN_REJECTED',
      isTimeout ? 'Timeout saat streaming audio' : 'Gagal streaming audio dari YouTube',
      { error: err.message, videoId }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/lyrics?q= (v5.1 — sama dengan v5.0)
   ════════════════════════════════════════════════ */
router.get('/lyrics', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return errorJson(res, 400, 'ERR_NO_QUERY', 'Query q wajib diisi');

  const cacheKey = hashQuery(q.toLowerCase());
  const cached = cacheGet(lyricsCache, cacheKey);
  if (cached) return res.json(cached.data);

  try {
    const response = await axios.get('https://lrclib.net/api/search', {
      params: { q },
      timeout: LYRICS_TIMEOUT_MS,
      headers: { 'User-Agent': LRCLIB_UA }
    });

    const results = Array.isArray(response.data) ? response.data : [];
    const best = results.find(r => r.syncedLyrics) || results[0] || null;

    const payload = {
      success: true,
      query: q,
      count: results.length,
      lyrics: best ? {
        id: best.id,
        trackName: best.trackName || '',
        artistName: best.artistName || '',
        albumName: best.albumName || '',
        duration: best.duration || 0,
        syncedLyrics: best.syncedLyrics || '',
        plainLyrics: best.plainLyrics || ''
      } : null
    };

    cacheSet(lyricsCache, cacheKey, {
      data: payload,
      expiresAt: Date.now() + LYRICS_TTL_MS
    });

    return res.json(payload);
  } catch (err) {
    const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT';
    return errorJson(res,
      isTimeout ? 504 : 502,
      'ERR_LYRICS_FAILED',
      isTimeout ? 'LRCLIB timeout' : 'Gagal mengambil lirik dari LRCLIB',
      { error: err.message, query: q }
    );
  }
});

/* ════════════════════════════════════════════════
   CATCH-ALL 404 (v5.1 — sama dengan v5.0)
   ════════════════════════════════════════════════ */
router.use((req, res) => {
  errorJson(res, 404, 'ERR_NOT_FOUND',
    'Endpoint YouTube tidak ditemukan',
    {
      method: req.method,
      path: req.originalUrl,
      availableEndpoints: [
        'GET /api/youtube/health',
        'GET /api/youtube/diag?id=VIDEO_ID',
        'GET /api/youtube/search?q=&limit=',
        'GET /api/youtube/stream?q=',
        'GET /api/youtube/audio?id=VIDEO_ID',
        'GET /api/youtube/lyrics?q='
      ]
    }
  );
});

module.exports = router;