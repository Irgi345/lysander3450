/* ================================================================
   IRGXYMODS — YOUTUBE AUDIO PROXY ROUTER (v6.2)
   Path  : app/api/youtube/route.js
   Mount : router.use('/youtube', require('./youtube/route'))

   ────────────────────────────────────────────────────────────────
   CHANGELOG v6.2 (perbaikan di atas v6.1)
   ────────────────────────────────────────────────────────────────
   🔧 Refactor: logika VISIONOS dipisah ke lib dan diimpor.
      Sebelumnya route.js self-contained — perbaikan lib/visitor.js
      v2.0, lib/innertube.js v2.0, lib/stream.js v2.0 TIDAK terpakai.
   🔧 Import dari lib:
      • lib/visitor.js  : getVisitorStatus, invalidateVisitor, VISIONOS_UA
      • lib/innertube.js: resolveViaVisionos
      • lib/stream.js   : parseRangeHeader, buildChunkPlan, tailProbe,
                          streamChunked, streamHls
   🔧 Hapus duplikasi internal: visionosClient, visionosHeaders,
      fetchVisitorId, getVisitorData(internal), invalidateVisitor(internal),
      resolveViaInnertube, streamVisionosChunked, streamHlsAudio,
      pipeStreamToRes, pickBestAudioFormat, hasNParam, buildChunkPlan(lokal),
      parseBrowserRange→ parseRangeHeader(lib) untuk VISIONOS,
      probeContentLength(lokal) tetap dipakai untuk yt-dlp.
   🔧 Normalisasi entry: resolveViaVisionos mengembalikan `itag`,
      route butuh `formatId` → normalizer `normalizeInnertubeEntry`.
   🔧 /health kini memakai getVisitorStatus() — menampilkan usia cache,
      generation, source, lastFailure, UA aktif.
   🔧 /diag menambahkan blok visitor diagnostics.
   🔧 /health lebih tahan: jika yt-dlp tidak terpasang, endpoint tetap
      membalas JSON (ytdlp=null + ytdlpError), bukan 500.
   🔧 Defensive import: bila salah satu lib hilang, route tetap
      termuat (AM tidak terpengaruh) dengan stub minimal — Spotify
      melaporkan error 503, bukan crash require().
   ────────────────────────────────────────────────────────────────
   KONTRAK RESPONSE TETAP SAMA dengan v6.1 — tidak ada breaking
   change untuk frontend js/spotify.js v5.2.
   ================================================================ */
'use strict';

const express = require('express');
const axios = require('axios');
const { execFile } = require('child_process');
const fs = require('fs');
const router = express.Router();

/* ────────────────────────────────────────────────
   0. CONFIG DASAR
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

const INNERTUBE_ENABLED = process.env.INNERTUBE_ENABLED !== '0';
const INNERTUBE_CHUNK_BYTES = Math.max(
  64 * 1024,
  Number(process.env.INNERTUBE_CHUNK_BYTES || 1024 * 1024)
);
const INNERTUBE_FAIL_TTL_MS = Number(process.env.INNERTUBE_FAIL_TTL_MS || 60 * 1000);

/* ────────────────────────────────────────────────
   1. IMPORT LIB — defensif, agar route tetap termuat
      bila salah satu lib hilang (AM tidak terpengaruh).
   ──────────────────────────────────────────────── */
let getVisitorStatus, invalidateVisitor, VISIONOS_UA;
let resolveViaVisionos;
let libParseRangeHeader, libBuildChunkPlan, libTailProbe;
let libStreamChunked, libStreamHls;

try {
  const visitorMod  = require('../../../lib/visitor');
  const innertubeMod = require('../../../lib/innertube');
  const streamMod    = require('../../../lib/stream');

  getVisitorStatus  = visitorMod.getVisitorStatus;
  invalidateVisitor = visitorMod.invalidateVisitor;
  VISIONOS_UA       = visitorMod.VISIONOS_UA;
  resolveViaVisionos = innertubeMod.resolveViaVisionos;
  libParseRangeHeader = streamMod.parseRangeHeader;
  libBuildChunkPlan   = streamMod.buildChunkPlan;
  libTailProbe        = streamMod.tailProbe;
  libStreamChunked    = streamMod.streamChunked;
  libStreamHls        = streamMod.streamHls;

  const missing = [];
  if (typeof getVisitorStatus !== 'function')   missing.push('lib/visitor.getVisitorStatus');
  if (typeof invalidateVisitor !== 'function')  missing.push('lib/visitor.invalidateVisitor');
  if (typeof VISIONOS_UA !== 'string')          missing.push('lib/visitor.VISIONOS_UA');
  if (typeof resolveViaVisionos !== 'function') missing.push('lib/innertube.resolveViaVisionos');
  if (typeof libParseRangeHeader !== 'function') missing.push('lib/stream.parseRangeHeader');
  if (typeof libBuildChunkPlan !== 'function')   missing.push('lib/stream.buildChunkPlan');
  if (typeof libTailProbe !== 'function')        missing.push('lib/stream.tailProbe');
  if (typeof libStreamChunked !== 'function')    missing.push('lib/stream.streamChunked');
  if (typeof libStreamHls !== 'function')        missing.push('lib/stream.streamHls');

  if (missing.length) {
    throw new Error('Ekspor lib tidak lengkap: ' + missing.join(', '));
  }

  if (DEBUG) console.log('[youtube/route] lib v2.0 termuat');
} catch (e) {
  console.error('[youtube/route] GAGAL load lib:', e.message);

  // Stub minimal — route tetap bisa dilayani, AM aman.
  getVisitorStatus  = () => ({ cached: false, error: e.message, client: { clientName: 'VISIONOS', clientId: '101', clientVersion: '1.02', userAgent: UA } });
  invalidateVisitor = () => {};
  VISIONOS_UA       = UA;
  resolveViaVisionos = async () => { throw new Error('lib/innertube tidak tersedia: ' + e.message); };
  libParseRangeHeader = () => null;
  libBuildChunkPlan   = () => ({ chunks: [], rangeStart: 0, rangeEnd: 0, totalLength: 0, invalid: true });
  libTailProbe        = async () => false;
  libStreamChunked    = async () => { throw new Error('lib/stream tidak tersedia'); };
  libStreamHls        = async () => { throw new Error('lib/stream tidak tersedia'); };
}

/* ────────────────────────────────────────────────
   2. YT-DLP — ANTI-THROTTLE (v5.1, tidak berubah)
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
   3. CACHE MAPS
   ──────────────────────────────────────────────── */
const urlCache           = new Map();
const metaCache          = new Map();
const streamCache        = new Map();
const lyricsCache        = new Map();
const lengthCache        = new Map();
const innertubeFailCache = new Map();

/* ────────────────────────────────────────────────
   4. SEMAPHORE + execFile yt-dlp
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
   5. UTILS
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
  return res.status(status).json({ success: false, code, message, ...extra });
}

function uaFor(entry) {
  return entry && entry.source === 'innertube' ? VISIONOS_UA : UA;
}

/* ────────────────────────────────────────────────
   6. NORMALIZER — lib/innertube mengembalikan `itag`,
      route butuh `formatId` + `client` + `clientIndex`.
   ──────────────────────────────────────────────── */
function normalizeInnertubeEntry(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('normalizeInnertubeEntry: input tidak valid');
  }
  return {
    url: raw.url || '',
    client: 'VISIONOS',
    clientIndex: 0,
    formatId: String(raw.itag || raw.formatId || ''),
    itag: String(raw.itag || raw.formatId || ''),
    mimeType: raw.mimeType || 'audio/mp4',
    bitrate: Number(raw.bitrate) || 0,
    hlsManifestUrl: raw.hlsManifestUrl || '',
    hasN: Boolean(raw.hasN),
    nLength: Number(raw.nLength) || 0,
    nSolved: Boolean(raw.nSolved),
    visitorData: raw.visitorData || '',
    source: 'innertube',
    expiresAt: raw.expiresAt || (Date.now() + URL_TTL_MS)
  };
}

/* ────────────────────────────────────────────────
   7. RANGE UTILS — versi lama untuk yt-dlp path
      (lib/stream punya parseRangeHeader yang berbeda bentuk)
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
    return { upstreamRange: `bytes=${browserRange.start}-`, responseRange: null };
  }
  if (browserRange.type === 'suffix') {
    if (!totalLength) return { upstreamRange: null, responseRange: null };
    const start = Math.max(0, totalLength - browserRange.suffix);
    return {
      upstreamRange: `bytes=${start}-${totalLength - 1}`,
      responseRange: `bytes ${start}-${totalLength - 1}/${totalLength}`
    };
  }
  return { upstreamRange: null, responseRange: null };
}

/* ────────────────────────────────────────────────
   8. METADATA RESOLVER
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
   9. AUDIO URL RESOLVER (v6.2)
      Tier 0: VISIONOS via lib/innertube (bukan internal)
      Tier 1: yt-dlp v5.1
   ──────────────────────────────────────────────── */
async function resolveAudioUrl(videoId, { forceFresh = false, clientIndex = 0, skipInnertube = false } = {}) {
  if (!forceFresh) {
    const cached = cacheGet(urlCache, videoId);
    if (cached) return cached;
  } else {
    urlCache.delete(videoId);
  }

  /* ── Tier 0: VISIONOS ───────────────────────── */
  if (!skipInnertube && INNERTUBE_ENABLED) {
    const failed = cacheGet(innertubeFailCache, videoId);
    if (forceFresh || !failed) {
      try {
        const raw = await resolveViaVisionos(videoId, { forceFresh });
        const entry = normalizeInnertubeEntry(raw);
        cacheSet(urlCache, videoId, entry);
        innertubeFailCache.delete(videoId);
        if (DEBUG) {
          console.log(`[resolveAudioUrl] ${videoId} → VISIONOS itag=${entry.formatId} bitrate=${entry.bitrate} hasHls=${Boolean(entry.hlsManifestUrl)}`);
        }
        return entry;
      } catch (e) {
        if (DEBUG) {
          console.warn(`[resolveAudioUrl] VISIONOS gagal:`, e.message.slice(0, 160));
        }
        cacheSet(innertubeFailCache, videoId, {
          expiresAt: Date.now() + INNERTUBE_FAIL_TTL_MS,
          reason: e.message ? e.message.slice(0, 120) : 'unknown'
        });
        // fall through ke yt-dlp
      }
    } else if (DEBUG) {
      console.log(`[resolveAudioUrl] ${videoId} skip VISIONOS (fail cache)`);
    }
  }

  /* ── Tier 1: yt-dlp (v5.1) ───────────────────── */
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
          itag: formatId,
          mimeType: '',
          bitrate: 0,
          hlsManifestUrl: '',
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
   10. PROBE CONTENT-LENGTH (dipakai untuk yt-dlp path)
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
   GET /api/youtube/health (v6.2)
   ════════════════════════════════════════════════ */
router.get('/health', async (req, res) => {
  let ytdlpVersion = null;
  let ytdlpError = null;
  try {
    ytdlpVersion = (await runYtDlp(['--version'], 8000, { modern: false })).trim();
  } catch (e) {
    ytdlpError = e.message;
  }

  const vstatus = getVisitorStatus();

  return res.json({
    success: true,
    version: '6.2',
    ytdlp: ytdlpVersion,
    ytdlpError,
    backendBase: buildProxyBase(req),
    concurrency: CONCURRENCY,
    resolverChain: ['visionos', 'ytdlp'],
    innertube: {
      enabled: INNERTUBE_ENABLED,
      client: vstatus?.client?.clientName || 'VISIONOS',
      clientId: vstatus?.client?.clientId || '101',
      clientVersion: vstatus?.client?.clientVersion || '1.02',
      deviceModel: vstatus?.client?.deviceModel || '',
      osVersion: vstatus?.client?.osVersion || '',
      userAgent: vstatus?.client?.userAgent || VISIONOS_UA,
      visitorCached: Boolean(vstatus?.cached),
      chunkBytes: INNERTUBE_CHUNK_BYTES,
      failCache: innertubeFailCache.size
    },
    visitor: vstatus,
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
      note: 'VISIONOS Tier 0 (via lib/innertube); yt-dlp Tier 1'
    },
    timestamp: new Date().toISOString()
  });
});

/* ════════════════════════════════════════════════
   GET /api/youtube/search (v6.2 — tidak berubah)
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

    return res.json({ success: true, query: q, count: items.length, items });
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
   GET /api/youtube/stream (v6.2 — kontrak sama)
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
   GET /api/youtube/diag?id=VIDEO_ID (v6.2)
   ════════════════════════════════════════════════ */
router.get('/diag', async (req, res) => {
  const videoId = String(req.query.id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    return errorJson(res, 400, 'ERR_RANGE_INVALID', 'Parameter id tidak valid');
  }

  const started = Date.now();
  const vstatus = getVisitorStatus();

  const result = {
    success: true,
    videoId,
    version: '6.2',
    resolverChain: ['visionos', 'ytdlp'],
    innertube: {
      enabled: INNERTUBE_ENABLED,
      client: vstatus?.client?.clientName || 'VISIONOS',
      clientId: vstatus?.client?.clientId || '101',
      clientVersion: vstatus?.client?.clientVersion || '1.02',
      visitorCached: Boolean(vstatus?.cached),
      visitorAgeMs: vstatus?.ageMs ?? null,
      visitorGeneration: vstatus?.generation ?? null
    },
    visitor: vstatus,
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
      hasHls: Boolean(entry.hlsManifestUrl),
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
        headers: {
          'User-Agent': uaFor(entry),
          'Accept': '*/*',
          'Range': 'bytes=0-262143',
          'Accept-Encoding': 'identity'
        },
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
        result.hint = 'Parameter n ada tapi nSolved=false. Pastikan yt-dlp modern + JS runtime.';
      } else if (result.resolved && result.resolved.source === 'innertube') {
        result.hint = 'VISIONOS dipakai tetapi throughput rendah — cek IP server (datacenter diblokir) dan status visitor.';
      } else {
        result.hint = 'Throughput < 64 KB — throttle belum teratasi. Cek yt-dlp --version + JS runtime + ejs:github.';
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
    result.hint = 'Resolve URL gagal. Cek /health untuk status VISIONOS dan yt-dlp.';
  }

  result.totalMs = Date.now() - started;
  return res.json(result);
});

/* ════════════════════════════════════════════════
   GET /api/youtube/audio?id=VIDEO_ID (v6.2)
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

    /* ── Jalur VISIONOS: lib/stream v2.0 ── */
    if (entry.source === 'innertube') {
      const libRange = libParseRangeHeader(req.headers.range);

      let totalLength = cacheGet(lengthCache, videoId)?.length || null;
      if (!totalLength) {
        totalLength = await probeContentLength(entry.url, VISIONOS_UA);
        if (totalLength) {
          cacheSet(lengthCache, videoId, {
            length: totalLength,
            expiresAt: Date.now() + LENGTH_TTL_MS
          });
        }
      }

      if (totalLength && totalLength > 0) {
        const plan = libBuildChunkPlan(libRange, totalLength, INNERTUBE_CHUNK_BYTES);

        if (plan && plan.invalid) {
          res.status(416);
          res.setHeader('Content-Range', `bytes */${plan.totalLength}`);
          return res.json({
            success: false,
            code: 'ERR_RANGE_INVALID',
            message: `Range out of bounds: ${req.headers.range} (total: ${plan.totalLength})`
          });
        }

        if (plan && plan.chunks && plan.chunks.length) {
          // tailProbe: deteksi dini URL capped sebelum headers terkirim
          const capped = await libTailProbe(entry.url, VISIONOS_UA, totalLength);

          if (!capped) {
            try {
              await libStreamChunked({
                videoId,
                entry,
                resolveEntry: async (fresh) => {
                  const raw = await resolveViaVisionos(videoId, { forceFresh: fresh });
                  const normalized = normalizeInnertubeEntry(raw);
                  cacheSet(urlCache, videoId, normalized);
                  return normalized;
                },
                res,
                plan,
                invalidateVisitor,
                ua: VISIONOS_UA
              });
              if (!res.writableEnded) res.end();
              return;
            } catch (se) {
              if (DEBUG) console.warn('[audio] VISIONOS chunked gagal:', se.message);
              if (res.headersSent) {
                try { res.end(); } catch {}
                return;
              }
              if (se.needHls && entry.hlsManifestUrl) {
                try {
                  await libStreamHls(entry.hlsManifestUrl, res, VISIONOS_UA);
                  return;
                } catch (he) {
                  if (DEBUG) console.warn('[audio] HLS fallback gagal:', he.message);
                }
              }
            }
          } else if (entry.hlsManifestUrl) {
            try {
              await libStreamHls(entry.hlsManifestUrl, res, VISIONOS_UA);
              return;
            } catch (he) {
              if (DEBUG) console.warn('[audio] HLS fallback gagal (capped):', he.message);
            }
          }
        }
      }

      // VISIONOS gagal → fallback ke yt-dlp
      entry = await resolveAudioUrl(videoId, { forceFresh: true, skipInnertube: true });
    }

    /* ── Jalur yt-dlp (v5.1) — single request ── */
    const browserRange = parseBrowserRange(req.headers.range);

    let totalLength = cacheGet(lengthCache, videoId)?.length || null;
    if (!totalLength) {
      totalLength = await probeContentLength(entry.url, UA);
      if (totalLength) {
        cacheSet(lengthCache, videoId, {
          length: totalLength,
          expiresAt: Date.now() + LENGTH_TTL_MS
        });
      }
    }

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
            usedEntry = await resolveAudioUrl(videoId, { forceFresh: true, clientIndex: nextIdx, skipInnertube: true });
          } catch (e2) {
            if (DEBUG) console.warn('[audio] resolve ulang gagal:', e2.message);
            break;
          }

          totalLength = await probeContentLength(usedEntry.url, UA);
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
      'content-type', 'content-length', 'content-range',
      'accept-ranges', 'etag', 'last-modified', 'cache-control'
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
   GET /api/youtube/lyrics?q= (v6.2 — tidak berubah)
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
   CATCH-ALL 404 (v6.2 — tidak berubah)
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