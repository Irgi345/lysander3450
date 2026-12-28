/* ================================================================
   lib/innertube.js — VISIONOS player resolver (v2.0)
   Dipakai oleh : app/api/youtube/route.js, lib/stream.js

   ────────────────────────────────────────────────────────────────
   KENAPA FILE INI PENTING
   ────────────────────────────────────────────────────────────────
   VISIONOS (clientName 'VISIONOS', clientId '101', version '1.02')
   mengembalikan URL audio langsung yang valid untuk seluruh file —
   tanpa signatureCipher, tanpa nsig descrambling, tanpa PoToken.
   Syarat mutlak:
     • User-Agent HARUS cocok dengan client (Mac Safari, bukan UA
       YouTube Music iOS).
     • visitorData HARUS berasal dari /youtubei/v1/visitor_id dan
       dikirim di context.client.visitorData + header X-Goog-Visitor-Id.
   Tanpa visitorData, /player membalas LOGIN_REQUIRED atau body 747
   byte tanpa streamingData.

   ────────────────────────────────────────────────────────────────
   PERUBAHAN v2.0
   ────────────────────────────────────────────────────────────────
   🔧 UA diganti ke Mac Safari (sebelumnya com.apple.android.music).
   🔧 visitorData kini benar-benar dikirim ke /player:
      context.client.visitorData + header X-Goog-Visitor-Id.
   🔧 Deteksi respons kosong / 747 byte / playabilityStatus gagal.
   🔧 Error LOGIN_REQUIRED dibedakan agar route bisa fallback ke yt-dlp
      tanpa retry sia-sia.
   🔧 Pemilihan format audio: utamakan itag 140, lalu 251/139/250/249;
      tidak lagi bergantung pada heuristik parameter n.
   🔧 Meneruskan hlsManifestUrl untuk fallback HLS di route.
   ================================================================ */
'use strict';

const axios = require('axios');
const { getVisitorData, invalidateVisitor, VISIONOS_UA } =
  require('./visitor');

const PLAYER_ENDPOINT =
  'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

const CLIENT_NAME = 'VISIONOS';
const CLIENT_ID = '101';
const CLIENT_VERSION = '1.02';
const DEVICE_MAKE = 'Apple';
const DEVICE_MODEL = 'RealityDevice17,1';
const OS_NAME = 'visionOS';
const OS_VERSION = '26.5.23O471';

const PLAYER_TIMEOUT_MS =
  Math.max(2000, Number(process.env.INNERTUBE_TIMEOUT_MS || 8000));

const AUDIO_ITAG_PRIORITY = ['140', '251', '139', '250', '249', '141'];

const DEBUG =
  process.env.INNERTUBE_DEBUG === '1' || process.env.YTDLP_DEBUG === '1';

/* ────────────────────────────────────────────────
   CLIENT + HEADER BUILDERS
   ──────────────────────────────────────────────── */
function buildClient(visitorData) {
  const client = {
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
  };
  if (visitorData) client.visitorData = visitorData;
  return client;
}

function buildHeaders(visitorData) {
  const h = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': VISIONOS_UA,
    'X-YouTube-Client-Name': CLIENT_ID,
    'X-YouTube-Client-Version': CLIENT_VERSION,
    'X-Goog-Api-Format-Version': '2',
    'Origin': 'https://www.youtube.com',
    'Referer': 'https://www.youtube.com/'
  };
  if (visitorData) h['X-Goog-Visitor-Id'] = visitorData;
  return h;
}

/* ────────────────────────────────────────────────
   FORMAT SELECTION
   ──────────────────────────────────────────────── */
function pickBestAudioFormat(adaptiveFormats) {
  const audio = adaptiveFormats.filter(
    (f) =>
      f &&
      typeof f.url === 'string' &&
      f.url &&
      /^audio\//i.test(f.mimeType || '')
  );
  if (!audio.length) return null;

  audio.sort((a, b) => {
    const ra = AUDIO_ITAG_PRIORITY.indexOf(String(a.itag));
    const rb = AUDIO_ITAG_PRIORITY.indexOf(String(b.itag));
    const ia = ra === -1 ? AUDIO_ITAG_PRIORITY.length : ra;
    const ib = rb === -1 ? AUDIO_ITAG_PRIORITY.length : rb;
    if (ia !== ib) return ia - ib;
    return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
  });

  return audio[0];
}

/* ────────────────────────────────────────────────
   RESPONSE VALIDATION
   ──────────────────────────────────────────────── */
function isEmptyResponse(data) {
  if (!data || typeof data !== 'object') return true;
  const s = data.streamingData;
  if (!s) return true;
  const hasAdaptive = Array.isArray(s.adaptiveFormats) && s.adaptiveFormats.length > 0;
  const hasHls = typeof s.hlsManifestUrl === 'string' && s.hlsManifestUrl.length > 0;
  return !hasAdaptive && !hasHls;
}

function makeLoginRequiredError(status, reason) {
  const err = new Error(
    `VISIONOS playability ${status}: ${reason || status}`
  );
  err.innertubeStatus = status;
  err.isLoginRequired = /LOGIN_REQUIRED|RISK_CONTROL/i.test(status);
  return err;
}

/* ────────────────────────────────────────────────
   PLAYER REQUEST
   ──────────────────────────────────────────────── */
async function playerRequest(videoId, visitorData) {
  const payload = {
    context: { client: buildClient(visitorData) },
    videoId,
    contentCheckOk: true,
    racyCheckOk: true
  };

  const resp = await axios.post(PLAYER_ENDPOINT, payload, {
    headers: buildHeaders(visitorData),
    timeout: PLAYER_TIMEOUT_MS,
    maxRedirects: 3,
    validateStatus: (s) => s === 200
  });

  return resp.data || {};
}

/* ────────────────────────────────────────────────
   PUBLIC: resolveViaVisionos
   ──────────────────────────────────────────────── */
/**
 * Resolve audio URL via VISIONOS.
 * @param {string} videoId
 * @param {object} opts { forceFresh: boolean, maxAttempts: number }
 * @returns {Promise<{
 *   url:string, itag:string, mimeType:string, bitrate:number,
 *   hlsManifestUrl:string, hasN:boolean, nSolved:boolean,
 *   visitorData:string, source:'innertube', expiresAt:number
 * }>}
 */
async function resolveViaVisionos(
  videoId,
  { forceFresh = false, maxAttempts = 3 } = {}
) {
  let lastErr = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let visitorData;
    try {
      visitorData = await getVisitorData({
        forceRefresh: forceFresh || attempt > 0
      });
    } catch (e) {
      lastErr = e;
      if (DEBUG) {
        console.warn(
          `[innertube] visitorData attempt ${attempt + 1} gagal:`,
          e.message.slice(0, 160)
        );
      }
      continue;
    }

    let data;
    try {
      data = await playerRequest(videoId, visitorData);
    } catch (e) {
      lastErr = e;
      invalidateVisitor();
      if (DEBUG) {
        console.warn(
          `[innertube] /player attempt ${attempt + 1} gagal:`,
          e.message.slice(0, 160)
        );
      }
      continue;
    }

    const pStatus = data?.playabilityStatus?.status;
    if (pStatus && pStatus !== 'OK') {
      const reason = data?.playabilityStatus?.reason || pStatus;
      lastErr = makeLoginRequiredError(pStatus, reason);
      invalidateVisitor();
      if (DEBUG) {
        console.warn(
          `[innertube] playability ${pStatus} attempt ${attempt + 1}:`,
          reason
        );
      }
      continue;
    }

    if (isEmptyResponse(data)) {
      lastErr = new Error(
        'VISIONOS: respons kosong (tanpa adaptiveFormats/hlsManifestUrl)'
      );
      invalidateVisitor();
      if (DEBUG) {
        console.warn(
          `[innertube] empty response attempt ${attempt + 1}`
        );
      }
      continue;
    }

    const formats = data.streamingData.adaptiveFormats || [];
    const best = pickBestAudioFormat(formats);
    const hlsManifestUrl = data.streamingData.hlsManifestUrl || '';

    if (!best && !hlsManifestUrl) {
      lastErr = new Error(
        'VISIONOS: tidak ada audio format dengan url dan tidak ada HLS'
      );
      invalidateVisitor();
      continue;
    }

    const url = best ? best.url : '';
    let hasN = false;
    let nLength = 0;
    try {
      if (url) {
        const u = new URL(url);
        const n = u.searchParams.get('n');
        if (n) {
          hasN = true;
          nLength = n.length;
        }
      }
    } catch {
      /* noop */
    }

    return {
      url,
      itag: best ? String(best.itag || '') : '',
      mimeType: best ? best.mimeType || 'audio/mp4' : '',
      bitrate: best ? Number(best.bitrate) || 0 : 0,
      hlsManifestUrl,
      hasN,
      nLength,
      nSolved: hasN && nLength > 20,
      visitorData,
      source: 'innertube',
      expiresAt: Date.now() + 25 * 60 * 1000
    };
  }

  throw lastErr || new Error('VISIONOS resolve gagal setelah beberapa percobaan');
}

module.exports = {
  resolveViaVisionos,
  VISIONOS_UA,
  VISIONOS_CLIENT_VERSION: CLIENT_VERSION
};