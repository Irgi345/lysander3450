/* ================================================================
   lib/visitor.js — VISIONOS visitorData provider (v2.0)
   Dipakai oleh : lib/innertube.js, lib/stream.js, app/api/youtube/route.js

   ────────────────────────────────────────────────────────────────
   KENAPA FILE INI PENTING
   ────────────────────────────────────────────────────────────────
   Client VISIONOS TIDAK butuh PoToken, signatureTimestamp, atau
   deobfuscation JS. Ia HANYA butuh visitorData yang valid.
   Referensi (yt-dlp, NewPipe, youtube-local, Flow, klaut/metube):
     • POST /youtubei/v1/visitor_id dengan context.client
       clientName=VISIONOS, clientVersion=1.02, clientScreen=WATCH,
       platform=MOBILE, deviceMake=Apple,
       deviceModel=RealityDevice17,1, osName=visionOS.
     • User-Agent HARUS Mac Safari (bukan UA YouTube Music iOS).
     • visitorData yang valid adalah proto panjang (diawali 'Cg…',
       panjang 40–520). Visitor ID pendek 11-char (VISITOR_INFO1_LIVE)
       membuat /player membalas 200 dengan body 747 byte tanpa stream.
     • visitorData dari WEB client juga proto panjang dan valid lintas
       client → dipakai sebagai fallback bila VISIONOS gagal.

   ────────────────────────────────────────────────────────────────
   KONTRAK EKSPOR (kompatibel dengan v1.x)
   ────────────────────────────────────────────────────────────────
     getVisitorData({ forceRefresh })  → Promise<string>
     invalidateVisitor()               → void
     fetchVisitorData(timeoutMs)       → Promise<string>
   Tambahan (aman, tidak breaking):
     getVisitorStatus()                → object diagnostik
     isValidVisitorData(str)           → boolean
     VISIONOS_UA                       → string UA kanonik
   ================================================================ */
'use strict';

const axios = require('axios');

/* ────────────────────────────────────────────────
   KONSTANTA ENDPOINT & CLIENT
   ──────────────────────────────────────────────── */
const VISITOR_ENDPOINT =
  'https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false';
const INNERTUBE_ORIGIN = 'https://www.youtube.com';

const CLIENT_NAME = 'VISIONOS';
const CLIENT_ID = process.env.VISIONOS_CLIENT_ID || '101';
const CLIENT_VERSION = process.env.VISIONOS_CLIENT_VERSION || '1.02';
const DEVICE_MAKE = 'Apple';
const DEVICE_MODEL = process.env.VISIONOS_DEVICE_MODEL || 'RealityDevice17,1';
const OS_NAME = 'visionOS';
const OS_VERSION = process.env.VISIONOS_OS_VERSION || '26.5.23O471';

/**
 * UA kanonik VISIONOS — Mac Safari.
 * JANGAN ganti ke com.apple.android.music (itu client YouTube Music iOS,
 * bukan VISIONOS) — visitor_id akan mengembalikan data yang tidak valid
 * untuk /player dan seluruh rantai akan jatuh ke fallback.
 */
const VISIONOS_UA = process.env.VISIONOS_UA
  || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

/* Client WEB untuk fallback visitorData (proto panjang, valid lintas client). */
const WEB_CLIENT_NAME = 'WEB';
const WEB_CLIENT_ID = '1';
const WEB_CLIENT_VERSION =
  process.env.WEB_CLIENT_VERSION || '2.20241201.00.00';

/* ────────────────────────────────────────────────
   KONFIGURASI RUNTIME
   ──────────────────────────────────────────────── */
const DEFAULT_TIMEOUT_MS = Math.max(2000, Number(process.env.VISITOR_TIMEOUT_MS || 8000));
const VISITOR_TTL_MS = Math.max(60 * 1000, Number(process.env.VISITOR_TTL_MS || 30 * 60 * 1000));
const MAX_ATTEMPTS = Math.max(1, Math.min(5, Number(process.env.VISITOR_MAX_ATTEMPTS || 3)));
const RETRY_BACKOFF_MS = Math.max(0, Number(process.env.VISITOR_RETRY_BACKOFF_MS || 350));
const NEGATIVE_CACHE_TTL_MS = Math.max(0, Number(process.env.VISITOR_FAIL_TTL_MS || 30 * 1000));

/**
 * Panjang minimum visitorData proto yang valid.
 * 11 = VISITOR_INFO1_LIVE (pendek) → ditolak.
 * 40–520 = proto panjang → diterima. Kita pakai 30 sebagai batas aman.
 */
const MIN_VISITOR_LENGTH = Math.max(20, Number(process.env.VISITOR_MIN_LENGTH || 30));
const MAX_VISITOR_LENGTH = 4096;

const DEBUG =
  process.env.VISITOR_DEBUG === '1' || process.env.YTDLP_DEBUG === '1';

/* ────────────────────────────────────────────────
   STATE MODULE-LEVEL
   ──────────────────────────────────────────────── */
let cachedVisitor = null;      // string visitorData
let cachedAt = 0;              // epoch ms saat cache disimpan
let cachedSource = '';         // 'visionos' | 'web'
let generation = 0;            // naik setiap invalidate → cegah tulis cache basi
let inflight = null;           // Promise yang sedang berjalan (dedupe)
let lastFailureAt = 0;         // epoch ms kegagalan terakhir
let lastFailureMsg = '';       // pesan kegagalan terakhir

/* ────────────────────────────────────────────────
   UTIL
   ──────────────────────────────────────────────── */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function preview(vd) {
  if (typeof vd !== 'string') return String(vd);
  return `${vd.slice(0, 16)}…(len=${vd.length})`;
}

/**
 * Validasi visitorData.
 * Aturan:
 *   • string
 *   • panjang 30..4096
 *   • hanya karakter base64url / base64 / url-encoded '=' '%'
 *   • BUKAN 11-char pendek (VISITOR_INFO1_LIVE)
 */
function isValidVisitorData(vd) {
  if (typeof vd !== 'string') return false;
  const s = vd.trim();
  if (s.length < MIN_VISITOR_LENGTH) return false;
  if (s.length > MAX_VISITOR_LENGTH) return false;
  if (s.length === 11) return false;
  if (!/^[A-Za-z0-9_\-=%]+$/.test(s)) return false;
  return true;
}

/* ────────────────────────────────────────────────
   PAYLOAD + HEADER BUILDERS
   ──────────────────────────────────────────────── */
function buildVisionosPayload() {
  return {
    context: {
      client: {
        clientName: CLIENT_NAME,
        clientVersion: CLIENT_VERSION,
        deviceMake: DEVICE_MAKE,
        deviceModel: DEVICE_MODEL,
        osName: OS_NAME,
        osVersion: OS_VERSION,
        hl: 'en',
        gl: 'US',
        clientScreen: 'WATCH',
        platform: 'MOBILE'
      },
      request: { useSsl: true },
      user: { lockedSafetyMode: false },
      internalExperimentFlags: []
    }
  };
}

function buildVisionosHeaders() {
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': VISIONOS_UA,
    'X-YouTube-Client-Name': CLIENT_ID,
    'X-YouTube-Client-Version': CLIENT_VERSION,
    'X-Goog-Api-Format-Version': '2',
    'Origin': INNERTUBE_ORIGIN,
    'Referer': INNERTUBE_ORIGIN + '/'
  };
}

function buildWebPayload() {
  return {
    context: {
      client: {
        clientName: WEB_CLIENT_NAME,
        clientVersion: WEB_CLIENT_VERSION,
        hl: 'en',
        gl: 'US'
      },
      request: { useSsl: true },
      user: { lockedSafetyMode: false }
    }
  };
}

function buildWebHeaders() {
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': VISIONOS_UA,
    'X-YouTube-Client-Name': WEB_CLIENT_ID,
    'X-YouTube-Client-Version': WEB_CLIENT_VERSION,
    'X-Goog-Api-Format-Version': '2',
    'Origin': INNERTUBE_ORIGIN,
    'Referer': INNERTUBE_ORIGIN + '/'
  };
}

/* ────────────────────────────────────────────────
   LOW-LEVEL: satu panggilan ke /visitor_id
   ──────────────────────────────────────────────── */
async function postVisitorEndpoint(payload, headers, timeoutMs) {
  const resp = await axios.post(VISITOR_ENDPOINT, payload, {
    headers,
    timeout: timeoutMs,
    maxRedirects: 3,
    validateStatus: (s) => s === 200
  });
  return resp && resp.data ? resp.data : {};
}

async function fetchVisionosVisitorOnce(timeoutMs) {
  const data = await postVisitorEndpoint(
    buildVisionosPayload(),
    buildVisionosHeaders(),
    timeoutMs
  );
  const vd = data?.responseContext?.visitorData;

  if (!isValidVisitorData(vd)) {
    throw new Error(
      `VISIONOS: visitorData tidak valid — ${preview(vd)}`
    );
  }
  return vd.trim();
}

async function fetchWebVisitorOnce(timeoutMs) {
  const data = await postVisitorEndpoint(
    buildWebPayload(),
    buildWebHeaders(),
    timeoutMs
  );
  const vd = data?.responseContext?.visitorData;

  if (!isValidVisitorData(vd)) {
    throw new Error(`WEB: visitorData tidak valid — ${preview(vd)}`);
  }
  return vd.trim();
}

/* ────────────────────────────────────────────────
   PUBLIC: fetchVisitorData
   ────────────────────────────────────────────────
   Retry VISIONOS MAX_ATTEMPTS kali dengan backoff, lalu fallback WEB
   bila masih ada sisa waktu. Total waktu dibatasi `timeoutMs`.
   ──────────────────────────────────────────────── */
async function fetchVisitorData(timeoutMs = DEFAULT_TIMEOUT_MS) {
  const totalBudget = Math.max(2000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + totalBudget;
  let lastErr = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 500) break;

    const attemptsLeft = MAX_ATTEMPTS - attempt + 1;
    const perAttempt = Math.max(1500, Math.floor(remaining / attemptsLeft));

    try {
      return await fetchVisionosVisitorOnce(perAttempt);
    } catch (e) {
      lastErr = e;
      if (DEBUG) {
        console.warn(
          `[visitor] VISIONOS attempt ${attempt}/${MAX_ATTEMPTS} gagal:`,
          e.message.slice(0, 180)
        );
      }
      if (attempt < MAX_ATTEMPTS) {
        const remainingBeforeBackoff = deadline - Date.now();
        const backoff = Math.min(
          RETRY_BACKOFF_MS * attempt,
          Math.max(0, remainingBeforeBackoff - 500)
        );
        if (backoff > 0) await sleep(backoff);
      }
    }
  }

  // Fallback WEB — visitorData proto panjang, valid lintas client.
  const remainingForWeb = deadline - Date.now();
  if (remainingForWeb > 500) {
    try {
      const vd = await fetchWebVisitorOnce(
        Math.max(1500, remainingForWeb)
      );
      if (DEBUG) console.log('[visitor] fallback WEB berhasil:', preview(vd));
      return vd;
    } catch (e) {
      if (DEBUG) {
        console.warn('[visitor] fallback WEB gagal:', e.message.slice(0, 180));
      }
    }
  }

  throw lastErr || new Error('Gagal mendapatkan visitorData (timeout)');
}

/* ────────────────────────────────────────────────
   PUBLIC: getVisitorData (cached + coalesced)
   ────────────────────────────────────────────────
   • Cache TTL VISITOR_TTL_MS.
   • In-flight dedupe: panggilan paralel berbagi satu fetch.
   • forceRefresh=true → lewati cache & negative cache.
   • Negative cache: setelah gagal, tahan NEGATIVE_CACHE_TTL_MS
     agar tidak hammer endpoint.
   • Generation counter: hasil fetch yang selesai setelah
     invalidate() TIDAK ditulis ke cache.
   ──────────────────────────────────────────────── */
async function getVisitorData({ forceRefresh = false } = {}) {
  const now = Date.now();

  if (!forceRefresh && cachedVisitor && now - cachedAt < VISITOR_TTL_MS) {
    return cachedVisitor;
  }

  if (
    !forceRefresh &&
    lastFailureAt &&
    now - lastFailureAt < NEGATIVE_CACHE_TTL_MS
  ) {
    throw new Error(
      `visitorData gagal sebelumnya (${lastFailureMsg || 'unknown'})`
    );
  }

  if (inflight) return inflight;

  const myGeneration = generation;

  inflight = (async () => {
    try {
      const vd = await fetchVisitorData();
      if (myGeneration === generation) {
        cachedVisitor = vd;
        cachedAt = Date.now();
        cachedSource = 'visionos'; // fallback WEB tetap disimpan sebagai proto valid
        lastFailureAt = 0;
        lastFailureMsg = '';
      }
      return vd;
    } catch (e) {
      if (myGeneration === generation) {
        lastFailureAt = Date.now();
        lastFailureMsg = e.message || 'unknown';
      }
      throw e;
    } finally {
      if (inflight) inflight = null;
    }
  })();

  return inflight;
}

/* ────────────────────────────────────────────────
   PUBLIC: invalidateVisitor
   ────────────────────────────────────────────────
   Dipanggil saat /player membalas LOGIN_REQUIRED atau CDN
   membalas 403 pada chunk lanjutan — visitor dianggap "walled".
   ──────────────────────────────────────────────── */
function invalidateVisitor() {
  generation++;
  cachedVisitor = null;
  cachedAt = 0;
  cachedSource = '';
  inflight = null;
  if (DEBUG) {
    console.log('[visitor] di-invalidate (generation →', generation, ')');
  }
}

/* ────────────────────────────────────────────────
   PUBLIC: getVisitorStatus (diagnostik /health)
   ──────────────────────────────────────────────── */
function getVisitorStatus() {
  return {
    cached: Boolean(cachedVisitor),
    ageMs: cachedVisitor ? Date.now() - cachedAt : null,
    ttlMs: VISITOR_TTL_MS,
    source: cachedSource || null,
    inflight: Boolean(inflight),
    generation,
    lastFailureAt: lastFailureAt || null,
    lastFailureMsg: lastFailureMsg || null,
    endpoint: VISITOR_ENDPOINT,
    minLength: MIN_VISITOR_LENGTH,
    client: {
      clientName: CLIENT_NAME,
      clientId: CLIENT_ID,
      clientVersion: CLIENT_VERSION,
      deviceModel: DEVICE_MODEL,
      osName: OS_NAME,
      osVersion: OS_VERSION,
      userAgent: VISIONOS_UA
    },
    webFallback: {
      clientName: WEB_CLIENT_NAME,
      clientVersion: WEB_CLIENT_VERSION
    }
  };
}

/* ────────────────────────────────────────────────
   EKSPOR
   ──────────────────────────────────────────────── */
module.exports = {
  getVisitorData,
  invalidateVisitor,
  fetchVisitorData,
  getVisitorStatus,
  isValidVisitorData,
  VISIONOS_UA,
  VISIONOS_CLIENT_VERSION: CLIENT_VERSION
};