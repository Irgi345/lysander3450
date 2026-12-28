/* ================================================================
   lib/stream.js — Chunked range streaming untuk VISIONOS (v2.0)
   Dipakai oleh : app/api/youtube/route.js

   ────────────────────────────────────────────────────────────────
   PERUBAHAN v2.0
   ────────────────────────────────────────────────────────────────
   • buildChunkPlan mengembalikan objek { chunks, rangeStart,
     rangeEnd, totalLength, invalid } — bukan array mentah.
   • parseRangeHeader sekarang mengenali suffix range dan open
     range dengan benar, serta mengembalikan null untuk header
     tidak valid.
   • fetchChunk: retry internal 1x untuk error jaringan; melempar
     error dengan properti `status` agar route bisa memutuskan
     re-roll visitor.
   • streamChunked: orkestrasi penuh — chunk demi chunk, backpressure
     via pipe() + drain, re-roll visitor saat 403, dan fallback HLS
     bila tersedia. Tidak menulis header sebelum chunk pertama
     berhasil, sehingga fallback masih mungkin.
   • tailProbe: deteksi dini URL yang dibatasi 1 MiB sebelum mulai
     streaming.
   • buildHlsPlan + streamHls: fallback HLS segmen (VISIONOS itag
     234) — segmen tidak terkena cap 1 MiB.
   ────────────────────────────────────────────────────────────────
   KONTRAK EKSPOR (kompatibel v1.x)
   ────────────────────────────────────────────────────────────────
     parseRangeHeader(header)        → object | null
     buildChunkPlan(range, total, chunkBytes) → object
     fetchChunk(url, start, end, ua) → axios response stream
   Tambahan (aman):
     tailProbe(url, ua, totalLength) → Promise<boolean>
     streamChunked(opts)             → Promise<void>
     streamHls(hlsUrl, res, ua)      → Promise<void>
   ================================================================ */
'use strict';

const axios = require('axios');

/* ────────────────────────────────────────────────
   KONFIGURASI
   ──────────────────────────────────────────────── */
const DEFAULT_CHUNK_BYTES = 1024 * 1024; // 1 MiB
const UPSTREAM_TIMEOUT_MS = 30000;
const PROBE_TIMEOUT_MS = 8000;
const MAX_CHUNK_RETRIES = 3;
const TAIL_PROBE_BYTES = 2;

const DEBUG =
  process.env.STREAM_DEBUG === '1' || process.env.YTDLP_DEBUG === '1';

/* ────────────────────────────────────────────────
   UTIL
   ──────────────────────────────────────────────── */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isStreamUsable(res) {
  return res && !res.destroyed && !res.writableEnded;
}

/* ────────────────────────────────────────────────
   RANGE PARSER
   ──────────────────────────────────────────────── */
/**
 * Parse header Range: bytes=…
 * @returns {null | {start:number|null,end:number|null,suffix:number|null}}
 */
function parseRangeHeader(header) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!m) return null;

  const [, s, e] = m;
  if (!s && !e) return null;

  const start = s ? parseInt(s, 10) : null;
  const end = e ? parseInt(e, 10) : null;
  const suffix = !s && e ? parseInt(e, 10) : null;

  if (start !== null && (!isFinite(start) || start < 0)) return null;
  if (end !== null && (!isFinite(end) || end < 0)) return null;
  if (suffix !== null && (!isFinite(suffix) || suffix <= 0)) return null;
  if (start !== null && end !== null && end < start) return null;

  return { start, end, suffix };
}

/* ────────────────────────────────────────────────
   CHUNK PLANNING
   ──────────────────────────────────────────────── */
/**
 * Bangun rencana chunk untuk konten dengan totalLength tertentu.
 * Jika totalLength tidak diketahui, kembalikan plan dengan satu
 * chunk besar; pemanggil harus menyiapkan fallback HLS atau
 * menerima streaming 200 penuh.
 *
 * @returns {{
 *   chunks: Array<{start:number,end:number}>,
 *   rangeStart:number, rangeEnd:number, totalLength:number,
 *   invalid:boolean
 * }}
 */
function buildChunkPlan(
  browserRange,
  totalLength,
  chunkBytes = DEFAULT_CHUNK_BYTES
) {
  const chunkSize = Math.max(64 * 1024, Number(chunkBytes) || DEFAULT_CHUNK_BYTES);

  if (!totalLength || totalLength <= 0) {
    return {
      chunks: [{ start: 0, end: chunkSize - 1 }],
      rangeStart: 0,
      rangeEnd: chunkSize - 1,
      totalLength: 0,
      invalid: false
    };
  }

  let start = 0;
  let end = totalLength - 1;

  if (browserRange) {
    if (browserRange.suffix !== null) {
      start = Math.max(0, totalLength - browserRange.suffix);
    } else {
      if (browserRange.start !== null) start = Math.max(0, browserRange.start);
      if (browserRange.end !== null) end = Math.min(totalLength - 1, browserRange.end);
    }
  }

  if (start >= totalLength || end < start) {
    return { chunks: [], rangeStart: start, rangeEnd: end, totalLength, invalid: true };
  }

  const chunks = [];
  for (let pos = start; pos <= end; pos += chunkSize) {
    chunks.push({ start: pos, end: Math.min(end, pos + chunkSize - 1) });
  }

  return {
    chunks,
    rangeStart: start,
    rangeEnd: end,
    totalLength,
    invalid: false
  };
}

/* ────────────────────────────────────────────────
   FETCH SATU CHUNK
   ──────────────────────────────────────────────── */
/**
 * Fetch satu chunk. Melempar Error dengan properti `status` bila
 * upstream menolak. Retry 1x untuk error jaringan (bukan 4xx/5xx).
 */
async function fetchChunk(url, rangeStart, rangeEnd, ua) {
  const headers = {
    'User-Agent': ua,
    'Accept': '*/*',
    'Accept-Encoding': 'identity',
    'Range': `bytes=${rangeStart}-${rangeEnd}`
  };

  let lastErr = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await axios.get(url, {
        responseType: 'stream',
        headers,
        timeout: UPSTREAM_TIMEOUT_MS,
        maxRedirects: 5,
        validateStatus: (s) => s >= 200 && s < 400
      });
      return resp;
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;

      const e = new Error(
        `Upstream chunk ${rangeStart}-${rangeEnd} gagal: ${err.message}`
      );
      e.status = status;
      e.upstreamCode = err.code;
      e.isNetworkError = !status;

      // 4xx → jangan retry
      if (status && status >= 400 && status < 500) {
        throw e;
      }

      // 5xx atau network error → retry sekali dengan backoff
      if (attempt < 2) {
        if (DEBUG) {
          console.warn(
            `[stream] chunk ${rangeStart}-${rangeEnd} attempt ${attempt} gagal, retry:`,
            err.message.slice(0, 120)
          );
        }
        await sleep(300 * attempt);
        continue;
      }

      throw e;
    }
  }

  throw lastErr || new Error('fetchChunk: unknown error');
}

/* ────────────────────────────────────────────────
   TAIL PROBE — deteksi cap 1 MiB
   ──────────────────────────────────────────────── */
/**
 * Coba ambil 2 byte terakhir dari range yang diminta browser.
 * Jika CDN membalas 403, kemungkinan URL dibatasi 1 MiB untuk
 * visitor ini → pemanggil sebaiknya re-roll visitor atau pakai HLS.
 *
 * @returns {Promise<boolean>} true = capped, false = sehat
 */
async function tailProbe(url, ua, totalLength) {
  if (!totalLength || totalLength <= 0) return false;

  const end = totalLength - 1;
  const start = Math.max(0, end - TAIL_PROBE_BYTES + 1);

  try {
    const resp = await axios.get(url, {
      responseType: 'stream',
      headers: {
        'User-Agent': ua,
        'Accept': '*/*',
        'Accept-Encoding': 'identity',
        'Range': `bytes=${start}-${end}`
      },
      timeout: PROBE_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: (s) => s >= 200 && s < 400
    });
    try { resp.data.destroy(); } catch {}
    return false;
  } catch (e) {
    if (e.response?.status === 403) {
      if (DEBUG) console.warn('[stream] tailProbe: 403 → URL capped');
      return true;
    }
    // Network error atau status lain → anggap tidak capped
    return false;
  }
}

/* ────────────────────────────────────────────────
   PIPE STREAM DENGAN BACKPRESSURE
   ──────────────────────────────────────────────── */
/**
 * Pipe upstream stream ke res dengan backpressure.
 * Promise resolve saat stream habis, reject saat error.
 */
function pipeToResponse(upstream, res) {
  return new Promise((resolve, reject) => {
    if (!upstream || !isStreamUsable(res)) return resolve();

    let settled = false;

    const cleanup = () => {
      upstream.removeListener('error', onError);
      upstream.removeListener('end', onEnd);
      res.removeListener('close', onClose);
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      try { upstream.destroy(); } catch {}
      cleanup();
      resolve();
    };

    upstream.on('error', onError);
    upstream.on('end', onEnd);
    res.on('close', onClose);

    // pipe() menangani backpressure otomatis
    upstream.pipe(res, { end: false });
  });
}

/* ────────────────────────────────────────────────
   STREAM CHUNKED — orkestrasi penuh
   ──────────────────────────────────────────────── */
/**
 * @param {object} opts
 * @param {string} opts.videoId
 * @param {object} opts.entry       — { url, mimeType, hlsManifestUrl, ... }
 * @param {Function} opts.resolveEntry — async (forceFreshVisitor) => entry baru
 * @param {import('http').ServerResponse} opts.res
 * @param {object} opts.plan        — hasil buildChunkPlan
 * @param {Function} opts.invalidateVisitor
 * @param {string} opts.ua
 */
async function streamChunked({
  videoId,
  entry,
  resolveEntry,
  res,
  plan,
  invalidateVisitor,
  ua
}) {
  const { chunks, rangeStart, rangeEnd, totalLength } = plan;
  let current = entry;
  let headersSent = false;

  for (let i = 0; i < chunks.length; i++) {
    if (!isStreamUsable(res)) return;

    const { start, end } = chunks[i];
    let attempt = 0;
    let resp = null;

    while (attempt < MAX_CHUNK_RETRIES && !resp) {
      attempt++;
      try {
        resp = await fetchChunk(current.url, start, end, ua);
      } catch (err) {
        if (err.status === 403 || err.status === 410) {
          if (DEBUG) {
            console.warn(
              `[stream] chunk ${start}-${end} ${err.status} → re-roll visitor`
            );
          }
          invalidateVisitor();
          try {
            current = await resolveEntry(true);
          } catch (re) {
            if (DEBUG) console.warn('[stream] re-resolve gagal:', re.message);
            throw re;
          }
          continue;
        }
        throw err;
      }
    }

    if (!resp) {
      const e = new Error(`Chunk ${start}-${end} gagal setelah ${attempt} percobaan`);
      e.needHls = true;
      throw e;
    }

    // Tulis header hanya sekali, pada chunk pertama yang berhasil
    if (!headersSent) {
      res.status(206);
      res.setHeader(
        'Content-Range',
        `bytes ${rangeStart}-${rangeEnd}/${totalLength}`
      );
      res.setHeader('Content-Length', String(rangeEnd - rangeStart + 1));
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', current.mimeType || 'audio/mp4');
      headersSent = true;
    }

    try {
      await pipeToResponse(resp.data, res);
    } catch (pipeErr) {
      if (DEBUG) console.warn('[stream] pipe error:', pipeErr.message);
      // Coba re-roll visitor sekali jika chunk belum habis
      if (attempt < MAX_CHUNK_RETRIES) {
        invalidateVisitor();
        try {
          current = await resolveEntry(true);
          i--; // ulangi chunk yang sama
          continue;
        } catch (re) {
          if (DEBUG) console.warn('[stream] re-resolve setelah pipe error gagal:', re.message);
        }
      }
      const e = new Error(`Pipe error pada chunk ${start}-${end}: ${pipeErr.message}`);
      e.needHls = true;
      throw e;
    }
  }

  if (!res.writableEnded) res.end();
}

/* ────────────────────────────────────────────────
   HLS FALLBACK (segmen)
   ──────────────────────────────────────────────── */
async function fetchText(url, ua, timeoutMs = 15000) {
  const r = await axios.get(url, {
    responseType: 'text',
    headers: { 'User-Agent': ua, 'Accept': '*/*' },
    timeout: timeoutMs,
    maxRedirects: 5,
    validateStatus: (s) => s >= 200 && s < 400,
    transformResponse: [(d) => d]
  });
  return String(r.data || '');
}

/**
 * Stream audio dari HLS VISIONOS (itag 234).
 * Tidak mendukung Range — browser menerima 200 penuh.
 */
async function streamHls(hlsUrl, res, ua) {
  const master = await fetchText(hlsUrl, ua);
  let mediaUrl = hlsUrl;
  let mediaText = master;

  if (/#EXT-X-STREAM-INF/i.test(master)) {
    const audioMatch =
      /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*URI="([^"]+)"/i.exec(master);
    if (audioMatch) {
      mediaUrl = new URL(audioMatch[1], hlsUrl).href;
    } else {
      const lines = master.split(/\r?\n/);
      let best = null;
      for (let i = 0; i < lines.length; i++) {
        if (/^#EXT-X-STREAM-INF/i.test(lines[i].trim())) {
          const bwM = /BANDWIDTH=(\d+)/i.exec(lines[i]);
          const bw = bwM ? parseInt(bwM[1], 10) : Infinity;
          const nextLine = lines[i + 1];
          if (nextLine && !nextLine.trim().startsWith('#')) {
            if (!best || bw < best.bw) best = { bw, uri: nextLine.trim() };
          }
        }
      }
      if (best) mediaUrl = new URL(best.uri, hlsUrl).href;
    }
    mediaText = await fetchText(mediaUrl, ua);
  }

  const segments = [];
  for (const line of mediaText.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    segments.push(new URL(t, mediaUrl).href);
  }
  if (!segments.length) throw new Error('HLS: tidak ada segment');

  const isTs = /\.ts(\?|$)/i.test(segments[0]);
  res.status(200);
  res.setHeader('Content-Type', isTs ? 'video/mp2t' : 'audio/mp4');
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('Cache-Control', 'no-store');

  for (const segUrl of segments) {
    if (!isStreamUsable(res)) break;
    const r = await axios.get(segUrl, {
      responseType: 'stream',
      headers: {
        'User-Agent': ua,
        'Accept': '*/*',
        'Accept-Encoding': 'identity'
      },
      timeout: UPSTREAM_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: (s) => s >= 200 && s < 400
    });
    await pipeToResponse(r.data, res);
  }
  if (!res.writableEnded) res.end();
}

/* ────────────────────────────────────────────────
   EKSPOR
   ──────────────────────────────────────────────── */
module.exports = {
  parseRangeHeader,
  buildChunkPlan,
  fetchChunk,
  tailProbe,
  streamChunked,
  streamHls,
  pipeToResponse,
  DEFAULT_CHUNK_BYTES,
  MAX_CHUNK_RETRIES
};