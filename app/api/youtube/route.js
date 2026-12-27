/* ================================================================
   IRGXYMODS — YOUTUBE AUDIO PROXY ROUTER (v3.0)
   Path  : app/api/youtube/route.js
   Mount : router.use('/youtube', require('./youtube/route'))
   Match : js/spotify.js v4.0 + html/spotify.html v4 + css/spotify.css v4

   ENDPOINTS:
     GET /api/youtube/health                → cek yt-dlp + cache info
     GET /api/youtube/search?q=&limit=      → daftar hasil (flat, cepat)
     GET /api/youtube/stream?q=             → resolve top-1 + audioUrl proxy  ← DIPAKAI v4.0
     GET /api/youtube/audio?id=VIDEO_ID     → proxy stream (Range 206)         ← DIPAKAI v4.0
     GET /api/youtube/lyrics?q=             → proxy LRCLIB (opsional)

   KOMPATIBILITAS v4.0:
     - /stream return { success, videoId, title, artist, duration,
                        thumbnail, artwork, audioUrl, source }
     - audioUrl = proxy URL (bukan direct YouTube CDN) → aman dari IP-binding
     - v4.0 fallback ke iTunes preview jika /stream gagal → tidak crash
   ================================================================ */
'use strict';

const express = require('express');
const axios = require('axios');
const { execFile } = require('child_process');
const router = express.Router();

/* ── CONFIG ──────────────────────────────────────────────────── */
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';

// Opsional: set kalau backend di belakang proxy/CDN dan Anda ingin audioUrl
// mengarah ke domain publik tertentu (misal 'https://music.irgxymods.my.id').
// Jika kosong → fallback ke host request (x-forwarded-host || req.get('host')).
const BACKEND_BASE_URL = (process.env.BACKEND_BASE_URL || '').replace(/\/+$/, '');

const SEARCH_TIMEOUT_MS = Number(process.env.YTDLP_SEARCH_TIMEOUT_MS || 25000);
const META_TIMEOUT_MS   = Number(process.env.YTDLP_META_TIMEOUT_MS   || 20000);
const URL_TIMEOUT_MS    = Number(process.env.YTDLP_URL_TIMEOUT_MS    || 18000);
const UPSTREAM_TIMEOUT  = Number(process.env.YTDLP_UPSTREAM_TIMEOUT_MS || 30000);

const URL_TTL_MS    = Number(process.env.YTDLP_URL_TTL_MS    || 25 * 60 * 1000);
const META_TTL_MS   = Number(process.env.YTDLP_META_TTL_MS   || 30 * 60 * 1000);
const STREAM_TTL_MS = Number(process.env.YTDLP_STREAM_TTL_MS || 20 * 60 * 1000);
const LYRICS_TTL_MS = Number(process.env.YTDLP_LYRICS_TTL_MS || 60 * 60 * 1000);

const MAX_CACHE_ENTRIES = 200;

const urlCache    = new Map();  // videoId -> { url, expiresAt }
const metaCache   = new Map();  // videoId -> { meta, expiresAt }
const streamCache = new Map();  // hashQuery -> { videoId, expiresAt }
const lyricsCache = new Map();  // hashQuery -> { data, expiresAt }

/* ── LOW-LEVEL HELPERS ───────────────────────────────────────── */

function runYtDlp(args, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP_BIN,
      args,
      { timeout: timeoutMs, maxBuffer: 25 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || 'yt-dlp failed').trim();
          const wrapped = new Error(msg);
          wrapped.code = err.code;
          wrapped.killed = err.killed;
          return reject(wrapped);
        }
        resolve(String(stdout));
      }
    );
  });
}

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

// Sanitasi query — hindari argumen yt-dlp bermasalah dari nama/artis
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

/* ── METADATA & URL RESOLVERS ────────────────────────────────── */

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

/* ══════════════════════════════════════════════════════════════
   GET /api/youtube/health
   ══════════════════════════════════════════════════════════════ */
router.get('/health', async (req, res) => {
  try {
    const version = (await runYtDlp(['--version'], 6000)).trim();
    return res.json({
      success: true,
      version: '3.0',
      ytdlp: version,
      backendBase: buildProxyBase(req),
      cached: {
        urls: urlCache.size,
        meta: metaCache.size,
        streams: streamCache.size,
        lyrics: lyricsCache.size
      }
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: 'yt-dlp tidak tersedia atau gagal dijalankan',
      error: err.message,
      hint: 'Termux: pkg install python ffmpeg && pip install -U yt-dlp | Ubuntu: apt install -y yt-dlp ffmpeg'
    });
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/youtube/search?q=&limit=
   v4.0 pakai iTunes untuk metadata; endpoint ini untuk debug/fleksibilitas
   ══════════════════════════════════════════════════════════════ */
router.get('/search', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return res.status(400).json({ success: false, message: 'Query q wajib diisi' });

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
    return res.status(500).json({
      success: false,
      message: 'Gagal mencari di YouTube',
      error: err.message
    });
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/youtube/stream?q=judul+artis
   DIPANGGIL v4.0 → resolveAudioForTrack(track)
   v4.0 cek: data.success === true && data.audioUrl ada
   ══════════════════════════════════════════════════════════════ */
router.get('/stream', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return res.status(400).json({ success: false, message: 'Query q wajib diisi' });

  const forceRefresh = req.query.force === '1';
  const cacheKey = hashQuery(q.toLowerCase());

  try {
    /* ── 1. Cek streamCache (query → videoId) ── */
    let videoId = null;
    if (!forceRefresh) {
      const cached = cacheGet(streamCache, cacheKey);
      if (cached) videoId = cached.videoId;
    }

    /* ── 2. Belum ada → search YouTube ── */
    if (!videoId) {
      // Tambah keyword "audio" untuk akurasi — menghindari video reaksi/cover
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
        return res.status(404).json({
          success: false,
          message: `Lagu tidak ditemukan di YouTube: "${q}"`,
          query: q
        });
      }

      videoId = String(first.id);
      cacheSet(streamCache, cacheKey, {
        videoId,
        expiresAt: Date.now() + STREAM_TTL_MS
      });
    }

    /* ── 3. Metadata lengkap (untuk durasi/artwork) ── */
    let meta;
    try {
      meta = await resolveMeta(videoId);
    } catch {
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

    /* ── 4. Return sesuai format v4.0 ── */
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
    return res.status(500).json({
      success: false,
      message: 'Gagal resolve stream YouTube',
      error: err.message,
      query: q
    });
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/youtube/audio?id=VIDEO_ID
   Proxy stream Range 206 — dipakai <audio> di v4.0 untuk seek & progress
   ══════════════════════════════════════════════════════════════ */
router.get('/audio', async (req, res) => {
  const videoId = String(req.query.id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    return res.status(400).json({ success: false, message: 'Parameter id tidak valid' });
  }

  let upstreamStream = null;

  try {
    let audioUrl;
    try {
      audioUrl = await resolveAudioUrl(videoId);
    } catch {
      audioUrl = await resolveAudioUrl(videoId, true);
    }

    const rangeRaw = req.headers.range;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      'Accept': '*/*'
    };

    // YouTube DASH menolak Range open-ended ("bytes=X-") → jangan kirim
    const wantsOpenEnded = !rangeRaw || /^bytes=\d+-$/.test(String(rangeRaw).trim());
    if (rangeRaw && !wantsOpenEnded) headers['Range'] = rangeRaw;

    let upstream;
    try {
      upstream = await axios.get(audioUrl, {
        responseType: 'stream',
        headers,
        timeout: UPSTREAM_TIMEOUT,
        maxRedirects: 5,
        validateStatus: s => s >= 200 && s < 400
      });
    } catch (err) {
      const status = err.response?.status;
      // CDN menolak URL cache → invalidate & retry sekali
      if (status === 403 || status === 410 || status === 404) {
        urlCache.delete(videoId);
        const freshUrl = await resolveAudioUrl(videoId, true);

        const retryHeaders = { ...headers };
        if (rangeRaw && !wantsOpenEnded) retryHeaders['Range'] = rangeRaw;
        else delete retryHeaders['Range'];

        upstream = await axios.get(freshUrl, {
          responseType: 'stream',
          headers: retryHeaders,
          timeout: UPSTREAM_TIMEOUT,
          maxRedirects: 5,
          validateStatus: s => s >= 200 && s < 400
        });
      } else {
        throw err;
      }
    }

    upstreamStream = upstream.data;
    res.status(upstream.status);

    const forward = [
      'content-type', 'content-length', 'content-range',
      'accept-ranges', 'etag', 'last-modified', 'cache-control'
    ];
    for (const h of forward) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
    if (!res.getHeader('content-type')) res.setHeader('Content-Type', 'audio/mp4');

    upstreamStream.on('error', () => {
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
    const status = err.response?.status === 416 ? 416 : 502;
    if (!res.headersSent) {
      return res.status(status).json({
        success: false,
        message: 'Gagal streaming audio dari YouTube',
        error: err.message
      });
    }
    try { res.end(); } catch {}
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/youtube/lyrics?q=judul+artis
   Proxy LRCLIB — opsional untuk v4.0 (saat ini v4.0 panggil LRCLIB
   langsung dari browser). Siap dipakai kalau nanti diubah.
   ══════════════════════════════════════════════════════════════ */
router.get('/lyrics', async (req, res) => {
  const q = sanitizeQuery(req.query.q);
  if (!q) return res.status(400).json({ success: false, message: 'Query q wajib diisi' });

  const cacheKey = hashQuery(q.toLowerCase());
  const cached = cacheGet(lyricsCache, cacheKey);
  if (cached) return res.json(cached.data);

  try {
    const response = await axios.get('https://lrclib.net/api/search', {
      params: { q },
      timeout: 10000,
      headers: { 'User-Agent': 'IRGXYMODS/1.0 (https://irgxymods.my.id)' }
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

    cacheSet(lyricsCache, cacheKey, { data: payload, expiresAt: Date.now() + LYRICS_TTL_MS });
    return res.json(payload);
  } catch (err) {
    return res.status(502).json({
      success: false,
      message: 'Gagal mengambil lirik dari LRCLIB',
      error: err.message,
      query: q
    });
  }
});

/* ── Catch-all sub-router ─────────────────────────────────────── */
router.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Endpoint YouTube tidak ditemukan',
    method: req.method,
    path: req.originalUrl
  });
});

module.exports = router;
