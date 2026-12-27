/* ================================================================
   IRGXYMODS — YOUTUBE AUDIO PROXY ROUTER (v4.0)
   Path  : app/api/youtube/route.js
   Mount : router.use('/youtube', require('./youtube/route'))
   Match : js/spotify.js v5.0 + html/spotify.html v4 + css/spotify.css v4
           + server.js v2 + app/api/route.js

   ENDPOINTS:
     GET /api/youtube/health                → diagnosa yt-dlp + cache
     GET /api/youtube/search?q=&limit=      → daftar hasil (flat, cepat)
     GET /api/youtube/stream?q=             → resolve top-1 + audioUrl proxy
     GET /api/youtube/audio?id=VIDEO_ID     → proxy stream Range 206 (seek efisien)
     GET /api/youtube/lyrics?q=             → proxy LRCLIB ({ success, lyrics })

   KONTRAK RESPONSE (dipakai v5.0):
     /stream:
       { success, videoId, title, artist, duration, thumbnail, artwork, audioUrl, source }
       v5.0 cek: data.success && data.audioUrl
     /lyrics:
       { success, query, count, lyrics: { id, trackName, artistName, syncedLyrics, plainLyrics, ... } }
       v5.0 cek: data.success && data.lyrics.syncedLyrics/plainLyrics

   ERROR RESPONSE (structured):
     { success: false, code: 'ERR_*', message, hint?, query? }
     Kode: ERR_NO_QUERY, ERR_YTDLP_MISSING, ERR_YTDLP_TIMEOUT,
           ERR_NO_RESULTS, ERR_CDN_REJECTED, ERR_RANGE_INVALID,
           ERR_LYRICS_FAILED, ERR_INTERNAL

   ENV OPSIONAL:
     YTDLP_PATH                 → path binary yt-dlp (default: 'yt-dlp')
     BACKEND_BASE_URL           → override domain audioUrl (untuk CDN/proxy)
     YTDLP_SEARCH_TIMEOUT_MS    → default 25000
     YTDLP_META_TIMEOUT_MS      → default 20000
     YTDLP_URL_TIMEOUT_MS       → default 18000
     YTDLP_UPSTREAM_TIMEOUT_MS  → default 30000
     YTDLP_URL_TTL_MS           → default 25 menit
     YTDLP_META_TTL_MS          → default 30 menit
     YTDLP_STREAM_TTL_MS        → default 20 menit
     YTDLP_LYRICS_TTL_MS        → default 60 menit
     YTDLP_LENGTH_TTL_MS        → default 60 menit
     YTDLP_CONCURRENCY          → default 3 (max parallel yt-dlp)
     YTDLP_DEBUG                → '1' untuk console debug
   ================================================================ */
'use strict';

const express = require('express');
const axios = require('axios');
const { execFile } = require('child_process');
const router = express.Router();

/* ────────────────────────────────────────────────
   CONFIG
   ──────────────────────────────────────────────── */
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
const BACKEND_BASE_URL = (process.env.BACKEND_BASE_URL || '').replace(/\/+$/, '');
const DEBUG = process.env.YTDLP_DEBUG === '1';

const SEARCH_TIMEOUT_MS = Number(process.env.YTDLP_SEARCH_TIMEOUT_MS || 25000);
const META_TIMEOUT_MS   = Number(process.env.YTDLP_META_TIMEOUT_MS   || 20000);
const URL_TIMEOUT_MS    = Number(process.env.YTDLP_URL_TIMEOUT_MS    || 18000);
const UPSTREAM_TIMEOUT  = Number(process.env.YTDLP_UPSTREAM_TIMEOUT_MS || 30000);
const HEAD_TIMEOUT_MS   = Number(process.env.YTDLP_HEAD_TIMEOUT_MS   || 8000);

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
   CACHE MAPS
   ──────────────────────────────────────────────── */
const urlCache    = new Map();  // videoId -> { url, expiresAt }
const metaCache   = new Map();  // videoId -> { meta, expiresAt }
const streamCache = new Map();  // hashQuery -> { videoId, expiresAt }
const lyricsCache = new Map();  // hashQuery -> { data, expiresAt }
const lengthCache = new Map();  // videoId -> { length, expiresAt }

/* ────────────────────────────────────────────────
   LOW-LEVEL: yt-dlp executor + simple semaphore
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

async function runYtDlp(args, timeoutMs = 25000) {
  await acquireSlot();
  try {
    return await new Promise((resolve, reject) => {
      execFile(
        YTDLP_BIN,
        args,
        { timeout: timeoutMs, maxBuffer: 25 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message || 'yt-dlp failed').trim();
            const e = new Error(msg);
            e.code = err.code;
            e.killed = err.killed;
            if (DEBUG) console.warn('[yt-dlp] fail:', msg.slice(0, 200));
            return reject(e);
          }
          if (DEBUG) console.log('[yt-dlp] ok:', args[0], stdout.length, 'bytes');
          resolve(String(stdout));
        }
      );
    });
  } finally {
    releaseSlot();
  }
}

/* ────────────────────────────────────────────────
   LOW-LEVEL: cache + utils
   ──────────────────────────────────────────────── */
function cacheGet(map, key) {
  const item = map.get(key);
  if (!item) return null;
  if (Date.now() > item.expiresAt) { map.delete(key); return null; }
  // LRU touch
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
   Mendukung:
     - bytes=X-Y   (closed)
     - bytes=X-    (open-ended)
     - bytes=-N    (suffix)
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
   METADATA & AUDIO URL RESOLVERS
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

async function resolveAudioUrl(videoId, forceFresh = false) {
  if (!forceFresh) {
    const cached = cacheGet(urlCache, videoId);
    if (cached) return cached.url;
  } else {
    urlCache.delete(videoId);
  }

  const stdout = await runYtDlp(
    [
      '-f', 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best',
      '-g',
      '--no-warnings',
      '--no-playlist',
      `https://www.youtube.com/watch?v=${videoId}`
    ],
    URL_TIMEOUT_MS
  );

  const url = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
  if (!url) throw new Error('yt-dlp tidak mengembalikan URL audio');

  cacheSet(urlCache, videoId, { url, expiresAt: Date.now() + URL_TTL_MS });
  return url;
}

/* ────────────────────────────────────────────────
   Content-Length resolver (HEAD ke CDN YouTube)
   Untuk seek Range efisien — konversi bytes=X- ke bytes=X-(N-1)
   ──────────────────────────────────────────────── */
async function getAudioContentLength(audioUrl) {
  try {
    const res = await axios.head(audioUrl, {
      headers: { 'User-Agent': UA, 'Accept': '*/*' },
      timeout: HEAD_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: s => s >= 200 && s < 400
    });
    const cl = parseInt(res.headers['content-length'] || '0', 10);
    return (isFinite(cl) && cl > 0) ? cl : null;
  } catch (e) {
    if (DEBUG) console.warn('[HEAD] gagal:', e.message);
    return null;
  }
}

/* ────────────────────────────────────────────────
   NEGOTIATE UPSTREAM RANGE
   Mengembalikan { upstreamRange, responseRange } berdasarkan browserRange
   + totalLength. Kalau tidak bisa → null (kirim full body).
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
    if (!totalLength) {
      // Tidak tahu total — tidak bisa konversi. Fallback full body.
      return { upstreamRange: null, responseRange: null };
    }
    if (browserRange.start >= totalLength) {
      return { invalid: true, totalLength };
    }
    return {
      upstreamRange: `bytes=${browserRange.start}-${totalLength - 1}`,
      responseRange: `bytes ${browserRange.start}-${totalLength - 1}/${totalLength}`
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

/* ════════════════════════════════════════════════
   GET /api/youtube/health
   ════════════════════════════════════════════════ */
router.get('/health', async (req, res) => {
  try {
    const version = (await runYtDlp(['--version'], 6000)).trim();
    return res.json({
      success: true,
      version: '4.0',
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
        debug: DEBUG
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return errorJson(res, 500, 'ERR_YTDLP_MISSING',
      'yt-dlp tidak tersedia atau gagal dijalankan',
      {
        error: err.message,
        hint: 'Termux: pkg install python ffmpeg && pip install -U yt-dlp | Ubuntu/Debian: sudo apt install -y python3 ffmpeg && sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp'
      }
    );
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/search?q=&limit=
   v5.0 tidak pakai endpoint ini (v5.0 pakai iTunes untuk metadata),
   tapi disediakan untuk debug & fleksibilitas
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
   GET /api/youtube/stream?q=judul+artis
   DIPANGGIL v5.0 → resolveAudioForTrack(track)
   Kontrak:
     { success: true, videoId, title, artist, duration, thumbnail,
       artwork, audioUrl, source: 'youtube' }
   ════════════════════════════════════════════════ */
router.get('/stream', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return errorJson(res, 400, 'ERR_NO_QUERY', 'Query q wajib diisi');

  const forceRefresh = req.query.force === '1';
  const cacheKey = hashQuery(q.toLowerCase());

  try {
    /* 1. Cek streamCache (query → videoId) */
    let videoId = null;
    if (!forceRefresh) {
      const cached = cacheGet(streamCache, cacheKey);
      if (cached) videoId = cached.videoId;
    }

    /* 2. Belum ada → search YouTube */
    if (!videoId) {
      // Keyword "audio" untuk akurasi (menghindari video reaksi / tutorial)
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

    /* 3. Metadata lengkap (untuk durasi/artwork) */
    let meta;
    try {
      meta = await resolveMeta(videoId);
    } catch (e) {
      // Fallback metadata minimal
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

    /* 4. Return sesuai format v5.0 */
    return res.json({
      success: true,
      videoId,
      title: meta.name,
      artist: meta.artist,
      duration: Math.round((meta.durationMs || 0) / 1000),
      thumbnail: meta.artwork,
      artwork: meta.artwork,
      audioUrl: buildAudioProxyUrl(req, videoId),
      source: 'youtube'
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
   GET /api/youtube/audio?id=VIDEO_ID
   Proxy stream dengan Range 206 (seek efisien)

   Alur Range negotiation v4.0:
     1. Browser kirim Range: bytes=X- (open-ended, kasus umum)
     2. Server HEAD ke CDN → dapat Content-Length N
     3. Konversi ke Range: bytes=X-(N-1) → YouTube balas 206
     4. Forward 206 + Content-Range ke browser
     5. Browser bisa seek efisien (skip byte)

   Fallback chain:
     • HEAD gagal → kirim tanpa Range → browser terima 200 full
     • CDN reject 403/410/404 → resolve URL fresh → retry
     • CDN reject lagi → fallback tanpa Range (200 full)
   ════════════════════════════════════════════════ */
router.get('/audio', async (req, res) => {
  const videoId = String(req.query.id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    return errorJson(res, 400, 'ERR_RANGE_INVALID', 'Parameter id tidak valid');
  }

  let upstreamStream = null;

  try {
    /* 1. Resolve URL audio */
    let audioUrl;
    try {
      audioUrl = await resolveAudioUrl(videoId);
    } catch (e) {
      audioUrl = await resolveAudioUrl(videoId, true);
    }

    /* 2. Dapatkan Content-Length (dari cache atau HEAD) */
    let totalLength = cacheGet(lengthCache, videoId)?.length || null;
    if (!totalLength) {
      totalLength = await getAudioContentLength(audioUrl);
      if (totalLength) {
        cacheSet(lengthCache, videoId, {
          length: totalLength,
          expiresAt: Date.now() + LENGTH_TTL_MS
        });
      }
    }

    /* 3. Parse Range dari browser */
    const browserRange = parseBrowserRange(req.headers.range);
    const negotiation = negotiateRange(browserRange, totalLength);

    /* 4. Handle Range invalid (416) */
    if (negotiation.invalid) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${negotiation.totalLength}`);
      return res.json({
        success: false,
        code: 'ERR_RANGE_INVALID',
        message: `Range out of bounds: ${req.headers.range} (total: ${negotiation.totalLength})`
      });
    }

    /* 5. Bangun header upstream */
    const upstreamHeaders = {
      'User-Agent': UA,
      'Accept': '*/*'
    };
    if (negotiation.upstreamRange) {
      upstreamHeaders['Range'] = negotiation.upstreamRange;
    }

    if (DEBUG) {
      console.log(`[audio] ${videoId} → browserRange=${JSON.stringify(browserRange)} total=${totalLength} upstream=${negotiation.upstreamRange}`);
    }

    /* 6. Request GET ke CDN YouTube */
    let upstream;
    try {
      upstream = await axios.get(audioUrl, {
        responseType: 'stream',
        headers: upstreamHeaders,
        timeout: UPSTREAM_TIMEOUT,
        maxRedirects: 5,
        validateStatus: s => s >= 200 && s < 400
      });
    } catch (err) {
      const status = err.response?.status;
      // CDN menolak URL cache (expired/di-block) → resolve fresh + retry
      if (status === 403 || status === 410 || status === 404) {
        if (DEBUG) console.warn(`[audio] CDN ${status} → retry dengan fresh URL`);
        urlCache.delete(videoId);
        lengthCache.delete(videoId);

        const freshUrl = await resolveAudioUrl(videoId, true);
        const retryHeaders = { 'User-Agent': UA, 'Accept': '*/*' };

        // Coba dengan Range kalau ada (biar seek efisien tetap terjaga)
        // Fallback tanpa Range kalau CDN masih menolak
        if (negotiation.upstreamRange) retryHeaders['Range'] = negotiation.upstreamRange;

        try {
          upstream = await axios.get(freshUrl, {
            responseType: 'stream',
            headers: retryHeaders,
            timeout: UPSTREAM_TIMEOUT,
            maxRedirects: 5,
            validateStatus: s => s >= 200 && s < 400
          });
        } catch (err2) {
          // Retry terakhir tanpa Range (paling kompatibel)
          delete retryHeaders['Range'];
          upstream = await axios.get(freshUrl, {
            responseType: 'stream',
            headers: retryHeaders,
            timeout: UPSTREAM_TIMEOUT,
            maxRedirects: 5,
            validateStatus: s => s >= 200 && s < 400
          });
        }
      } else {
        throw err;
      }
    }

    upstreamStream = upstream.data;

    /* 7. Forward status & headers */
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

    /* 8. Pipe dengan error & disconnect handling */
    upstreamStream.on('error', (e) => {
      if (DEBUG) console.warn('[audio] stream error:', e.message);
      if (!res.headersSent) res.status(502);
      try { res.end(); } catch {}
    });

    req.on('close', () => {
      if (upstreamStream) {
        try { upstreamStream.destroy(); } catch {}
      }
    });

    upstreamStream.pipe(res);
  } catch (err) {
    if (upstreamStream) {
      try { upstreamStream.destroy(); } catch {}
    }

    const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || err.killed;
    const status = isTimeout ? 504
      : (err.response?.status === 416 ? 416 : 502);

    if (!res.headersSent) {
      return errorJson(res, status,
        isTimeout ? 'ERR_YTDLP_TIMEOUT'
          : (err.response?.status === 416 ? 'ERR_RANGE_INVALID' : 'ERR_CDN_REJECTED'),
        isTimeout ? 'Timeout saat streaming audio'
          : (err.response?.status === 416 ? 'Range tidak valid'
            : 'Gagal streaming audio dari YouTube'),
        { error: err.message, videoId }
      );
    }
    try { res.end(); } catch {}
  }
});

/* ════════════════════════════════════════════════
   GET /api/youtube/lyrics?q=judul+artis
   DIPANGGIL v5.0 → fetchLyrics(track) [sumber #1]
   Proxy LRCLIB — kontrak response:
     { success: true, query, count, lyrics: { id, trackName, artistName,
       albumName, duration, syncedLyrics, plainLyrics } | null }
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
      timeout: 10000,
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
   CATCH-ALL 404 untuk sub-router
   ════════════════════════════════════════════════ */
router.use((req, res) => {
  errorJson(res, 404, 'ERR_NOT_FOUND',
    'Endpoint YouTube tidak ditemukan',
    {
      method: req.method,
      path: req.originalUrl,
      availableEndpoints: [
        'GET /api/youtube/health',
        'GET /api/youtube/search?q=&limit=',
        'GET /api/youtube/stream?q=',
        'GET /api/youtube/audio?id=VIDEO_ID',
        'GET /api/youtube/lyrics?q='
      ]
    }
  );
});

module.exports = router;