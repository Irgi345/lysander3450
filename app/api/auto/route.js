/*
  ╔══════════════════════════════════════════════════════════════════════════╗
  ║  IRGXYMODS — AUTO PREMIUM ENGINE                                         ║
  ║  File        : app/api/auto/route.js                                     ║
  ║  Endpoint    : POST /api/auto                                            ║
  ║  Version     : 26.0.0 — HARDCORE OOBCODE EXTRACTOR                       ║
  ╠══════════════════════════════════════════════════════════════════════════╣
  ║  Perbaikan v26 (dari v25):                                               ║
  ║    • extractOobCode: terima array/objek + gabung semua string            ║
  ║    • collectBodyFromObject: pertahankan href URL sebelum strip HTML      ║
  ║    • fetchMessageContent: return OBJEK {body, html, snippet, raw}        ║
  ║    • Regex baru: oobCode%253D / oobCode%25253D / oobCode&#x3D; / =3D      ║
  ║    • Fallback URL query parser: firebaseapp.com/__/auth/action?...       ║
  ║    • Preview log 100 → 300 char                                          ║
  ║    • emptyBodyInlineRetries default 3 → 5                                ║
  ╚══════════════════════════════════════════════════════════════════════════╝
*/

'use strict';

const express = require('express');
const crypto  = require('crypto');
const fetch   = require('node-fetch');

const router = express.Router();

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 1 — SAFE LOADING LIB LOKAL
   ═══════════════════════════════════════════════════════════════════════════ */
let auth                  = null;
let friendlyFirebaseError = null;
let incrementStats        = null;
let getStats              = null;
let LIB_LOAD_ERROR        = null;

try {
  auth = require('../../../lib/auth');
  ({ friendlyFirebaseError } = require('../../../lib/errors'));
  ({ incrementStats, getStats } = require('../../../lib/stats'));
} catch (error) {
  LIB_LOAD_ERROR = error && error.message ? error.message : String(error);
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 2 — KONFIGURASI
   ═══════════════════════════════════════════════════════════════════════════ */
function readInt(envKey, defaultValue, min, max) {
  const raw = Number(process.env[envKey]);
  if (!Number.isFinite(raw)) return defaultValue;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

const CONFIG = {
  totalBudgetMs:           readInt('AUTO_TOTAL_BUDGET_MS', 58000, 15000, 290000),
  maxPollPerProviderMs:    readInt('AUTO_POLL_MAX_MS',     55000, 8000, 60000),
  pollIntervalMs:          readInt('AUTO_POLL_INTERVAL_MS', 2500, 1500, 5000),
  fetchTimeoutMs:          readInt('AUTO_FETCH_TIMEOUT_MS', 10000, 3000, 15000),
  reserveAuthMs:           readInt('AUTO_RESERVE_AUTH_MS', 10000, 5000, 20000),
  sendLinkAttempts:        readInt('AUTO_SEND_LINK_ATTEMPTS', 2, 1, 3),
  emptyBodyInlineRetries:  readInt('AUTO_EMPTY_BODY_RETRIES', 5, 1, 6),      // v26: 3 → 5
  emptyBodyInlineDelayMs:  readInt('AUTO_EMPTY_BODY_RETRY_MS', 2500, 1500, 6000), // v26: 4000 → 2500
  maxBodyAttemptsPerEmail: readInt('AUTO_MAX_BODY_ATTEMPTS', 10, 4, 20),
  minPollBudgetMs:         readInt('AUTO_MIN_POLL_BUDGET_MS', 10000, 5000, 20000),
};

const EMAIL_PREFIX = String(process.env.AUTO_EMAIL_PREFIX || '').trim().toLowerCase();
const NEVERLA_API  = 'https://mail.neverla.web.id/v1';
const NEVERLA_FALLBACK_DOMAIN = String(process.env.AUTO_NEVERLA_FALLBACK_DOMAIN || 'neverla.web.id').trim();

const BASE_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'accept-language': 'en-US,en;q=0.9',
};

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 3 — UTILITAS UMUM
   ═══════════════════════════════════════════════════════════════════════════ */
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function isoNow() { return new Date().toISOString(); }
function toSeconds(ms) { return Math.round(ms / 1000); }
function hostOf(url) { try { return new URL(url).hostname; } catch (_) { return String(url); } }

function randomUsername(len = 10) {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const alnum   = 'abcdefghijklmnopqrstuvwxyz0123456789';

  if (EMAIL_PREFIX) {
    const cleanPrefix = EMAIL_PREFIX.replace(/[^a-z0-9]/g, '').slice(0, 12) || 'user';
    const restLen = Math.max(3, Math.min(8, len - cleanPrefix.length));
    let rest = '';
    for (let i = 0; i < restLen; i++) {
      rest += alnum[crypto.randomInt(alnum.length)];
    }
    return cleanPrefix + rest;
  }

  const first = letters[crypto.randomInt(letters.length)];
  let out = first;
  for (let i = 1; i < len; i++) {
    out += alnum[crypto.randomInt(alnum.length)];
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 4 — INBOX URL (SINGLE PROVIDER: NEVERLA)
   ═══════════════════════════════════════════════════════════════════════════ */
function buildInboxUrl(address) {
  const e = encodeURIComponent(String(address || ''));
  return `https://mail.neverla.web.id/?address=${e}`;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 5 — HTTP HELPER (AbortController, dual timeout)
   ═══════════════════════════════════════════════════════════════════════════ */
async function fetchRaw(url, options = {}, timeoutMs = CONFIG.fetchTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch (_) { /* noop */ } }, timeoutMs);
  const headers = { ...BASE_HEADERS, ...(options.headers || {}) };
  try {
    const response = await fetch(url, { ...options, headers, signal: controller.signal });
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      text: text || '',
    };
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.type === 'aborted')) {
      throw new Error(`Request timeout (${timeoutMs}ms): ${hostOf(url)}`);
    }
    throw new Error(`Network error (${hostOf(url)}): ${(error && error.message) || error}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options = {}, timeoutMs = CONFIG.fetchTimeoutMs) {
  const raw = await fetchRaw(url, options, timeoutMs);
  const host = hostOf(url);
  const trimmed = (raw.text || '').trim();

  let parsed = undefined;
  if (trimmed) {
    try { parsed = JSON.parse(trimmed); }
    catch (_) { /* bukan JSON valid */ }
  }

  if (!raw.ok) {
    const detail =
      (parsed && parsed.error && (parsed.error.message || parsed.error)) ||
      (parsed && parsed.message) ||
      trimmed.slice(0, 140).replace(/\s+/g, ' ') ||
      `HTTP ${raw.status}`;
    const error = new Error(`${host} [${raw.status}]: ${String(detail)}`);
    error.status = raw.status;
    throw error;
  }

  if (parsed === undefined) {
    const preview = trimmed.slice(0, 120).replace(/\s+/g, ' ');
    throw new Error(`Invalid JSON from ${host}: "${preview || '<empty>'}"`);
  }

  return parsed;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 6 — EKSTRAKSI BODY MULTI-FIELD (v26: href preserved)
   ═══════════════════════════════════════════════════════════════════════════ */
function stripHtmlTags(html) {
  if (!html) return '';
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// v26: ekstrak URL dari atribut href sebelum HTML di-strip
function extractHrefs(html) {
  if (!html) return [];
  const out = [];
  const re = /href\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(String(html))) !== null) {
    if (m[1] && /^https?:\/\//i.test(m[1].trim())) out.push(m[1].trim());
  }
  return out;
}

const BODY_TEXT_KEYS = [
  'body_text', 'textBody', 'text_body', 'bodyText', 'plain', 'plainText',
  'text', 'body', 'content', 'raw', 'snippet', 'preview', 'message',
  'text_content', 'textContent', 'rawBody',
];
const BODY_HTML_KEYS = [
  'body_html', 'htmlBody', 'html_body', 'bodyHtml', 'html', 'htmlContent',
  'html_content', 'bodyHtmlContent', 'htmlBodyContent',
];

function collectBodyFromObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return '';
  const parts = [];

  for (const key of BODY_TEXT_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) parts.push(val);
  }
  for (const key of BODY_HTML_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      parts.push(val);
      // v26: pertahankan href sebelum strip
      const hrefs = extractHrefs(val);
      if (hrefs.length) parts.push(hrefs.join('\n'));
      const stripped = stripHtmlTags(val);
      if (stripped) parts.push(stripped);
    }
  }

  for (const wrapper of ['data', 'message', 'email', 'mail', 'item', 'result', 'payload', 'parts', 'attachments']) {
    if (obj[wrapper] && typeof obj[wrapper] === 'object') {
      const nested = collectBodyFromObject(obj[wrapper], depth + 1);
      if (nested) parts.push(nested);
    }
  }

  return parts.filter(Boolean).join('\n');
}

function isEffectivelyEmpty(body) {
  if (!body) return true;
  const text = String(body).trim();
  if (!text) return true;
  if (/^<pre[^>]*>[\s\S]*<\/pre>$/i.test(text) && stripHtmlTags(text).length === 0) return true;
  if (/^<html>[\s\S]*<body>\s*<\/body>[\s\S]*<\/html>$/i.test(text)) return true;
  const stripped = stripHtmlTags(text);
  if (stripped.length < 20 && /^[\s.…&nbsp;]+$/i.test(stripped)) return true;
  return false;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 7 — ANALISIS & SKOR EMAIL
   ═══════════════════════════════════════════════════════════════════════════ */
const SYSTEM_SENDER_HINTS = [
  'neverla', 'mail.neverla',
  'noreply@neverla', 'no-reply@neverla',
  'mailer-daemon', 'postmaster',
];

const WELCOME_SUBJECT_PATTERNS = [
  /^welcome\b/i, /selamat datang/i, /thank you for using/i,
  /random user/i, /your temp/i, /account created/i,
  /email created/i, /disposable/i, /spam fighter/i,
  /verify your neverla/i,
];

const PRIORITY_SENDER_HINTS = [
  'firebase', 'alightcreative', 'alight-creative', 'alight',
  'accounts.google', 'no-reply', 'noreply', 'donotreply',
];

const PRIORITY_SUBJECT_PATTERNS = [
  /sign[\s-]?in/i, /log[\s-]?in/i, /magic\s*link/i, /alight/i,
  /verif/i, /confirm/i, /security\s*code/i, /your.*code/i,
  /action\s*required/i, /link/i,
];

function analyzeEmail(message) {
  const from    = String(message.from || '').toLowerCase();
  const subject = String(message.subject || '');
  const snippet = String(message.snippet || '');
  const combined = `${subject} ${snippet}`.toLowerCase();

  if (SYSTEM_SENDER_HINTS.some(hint => from.includes(hint))) {
    return { score: -100, reason: `pengirim sistem Neverla (${from.slice(0, 40)})` };
  }

  const looksWelcome = WELCOME_SUBJECT_PATTERNS.some(p => p.test(subject) || p.test(snippet));
  const looksVerification = PRIORITY_SUBJECT_PATTERNS.some(p => p.test(subject));
  if (looksWelcome && !looksVerification) {
    return { score: -100, reason: `email welcome (${subject.slice(0, 40)})` };
  }

  let score = 1;
  if (PRIORITY_SENDER_HINTS.some(hint => from.includes(hint))) score += 100;
  if (PRIORITY_SUBJECT_PATTERNS.some(pattern => pattern.test(subject))) score += 80;
  if (/alight|firebase|motion/i.test(combined)) score += 50;

  return { score, reason: score > 1 ? 'kandidat verifikasi' : 'netral' };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 8 — DEKODER & EKSTRAKSI oobCode MULTI-PASS (v26)
   ═══════════════════════════════════════════════════════════════════════════ */
function decodeQuotedPrintable(input) {
  return String(input)
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return code >= 0 && code <= 255 ? String.fromCharCode(code) : _;
    });
}
function decodeHtmlEntities(input) {
  return String(input)
    .replace(/&amp;/gi, '&')
    .replace(/&#x3D;/gi, '=')
    .replace(/&#61;/gi, '=')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}
function decodeUrlRepeated(input, rounds = 6) {
  let current = String(input);
  for (let i = 0; i < rounds; i++) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      current = decoded;
    } catch (_) { break; }
  }
  return current;
}
function decodeBase64MimeBlocks(input) {
  const matches = String(input).match(/[A-Za-z0-9+/=\r\n]{80,}/g);
  if (!matches) return '';
  const out = [];
  for (const block of matches) {
    try {
      const clean = block.replace(/[\r\n]/g, '');
      const decoded = Buffer.from(clean, 'base64').toString('utf8');
      if (/oobCode|firebase|alight/i.test(decoded)) out.push(decoded);
    } catch (_) { /* abaikan */ }
  }
  return out.join('\n');
}
function sanitizeOobCode(raw) {
  const cleaned = String(raw).replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.length >= 10 ? cleaned : null;
}

/* v26: gabung semua string dari array/objek */
function flattenToText(input, depth = 0) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  if (depth > 4) return '';
  if (Array.isArray(input)) {
    return input.map(i => flattenToText(i, depth + 1)).filter(Boolean).join('\n');
  }
  if (typeof input === 'object') {
    const out = [];
    for (const k of Object.keys(input)) {
      const v = input[k];
      if (typeof v === 'string' || Array.isArray(v) || (v && typeof v === 'object')) {
        const s = flattenToText(v, depth + 1);
        if (s) out.push(s);
      }
    }
    return out.join('\n');
  }
  return String(input);
}

/* v26: fallback parse URL firebase action */
function extractOobCodeFromUrl(text) {
  const urls = String(text).match(/https?:\/\/[^\s"'<>]+/gi) || [];
  for (const url of urls) {
    if (!/firebaseapp\.com|web\.app|alightcreative/i.test(url)) continue;
    try {
      const u = new URL(url);
      const code = u.searchParams.get('oobCode');
      if (code) {
        const clean = sanitizeOobCode(code);
        if (clean) return clean;
      }
    } catch (_) { /* lanjut */ }
  }
  return null;
}

function extractOobCode(input) {
  const base = flattenToText(input);
  if (!base) return null;

  const variants = new Set([base]);

  const qp = decodeQuotedPrintable(base);
  variants.add(qp);

  const htmlDecoded = decodeHtmlEntities(qp);
  variants.add(htmlDecoded);

  const unescaped = htmlDecoded
    .replace(/\\\//g, '/')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u0026/gi, '&');
  variants.add(unescaped);

  variants.add(decodeUrlRepeated(unescaped, 6));
  variants.add(decodeUrlRepeated(base, 6));
  variants.add(decodeUrlRepeated(qp, 6));

  const b64 = decodeBase64MimeBlocks(base);
  if (b64) variants.add(b64);

  for (const text of variants) {
    let match = text.match(/oobCode(?:\s*=\s*|%3D|%253D|%25253D|&#x3D;|&#61;|\\u003d)["']?([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    match = text.match(/["']?oobCode["']?\s*[:=]\s*["']([A-Za-z0-9_-]{10,})["']/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    match = text.match(/mode=signIn[^"'\s&]*[&?]oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    match = text.match(/action\?[^"'\s]*oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    match = text.match(/https?:\/\/[^\s"']*(?:firebaseapp\.com|web\.app)[^\s"']*oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    match = text.match(/apiKey=[^&\s"']+[^\s"']*oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }
  }

  // v26: fallback URL parser
  for (const text of variants) {
    const fromUrl = extractOobCodeFromUrl(text);
    if (fromUrl) return fromUrl;
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 9 — PROVIDER TUNGGAL: NEVERLA MAIL
   ═══════════════════════════════════════════════════════════════════════════ */
async function fetchNeverlaDomain() {
  const endpoints = [
    `${NEVERLA_API}/domains`,
    `${NEVERLA_API}/domain`,
    `${NEVERLA_API}/public/domains`,
    `${NEVERLA_API}/domains/public`,
  ];

  for (const url of endpoints) {
    try {
      const resp = await fetchJson(url, { headers: BASE_HEADERS });
      let list = [];

      if (Array.isArray(resp)) list = resp;
      else if (resp && Array.isArray(resp.public)) list = resp.public;
      else if (resp && Array.isArray(resp.domains)) list = resp.domains;
      else if (resp && Array.isArray(resp.data)) list = resp.data;
      else if (resp && resp.data && Array.isArray(resp.data.domains)) list = resp.data.domains;

      const cleaned = list
        .map(d => (typeof d === 'string' ? d : (d && (d.domain || d.name || d.hostname || d.host))))
        .map(s => (typeof s === 'string' ? s.trim().toLowerCase() : ''))
        .filter(Boolean);

      if (cleaned.length) return cleaned[0];
    } catch (_) { /* coba endpoint berikutnya */ }
  }

  return null;
}

function extractMessageArray(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.messages)) return data.messages;
  if (Array.isArray(data.data)) return data.data;
  if (Array.isArray(data.emails)) return data.emails;
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.list)) return data.list;
  if (data.data && Array.isArray(data.data.messages)) return data.data.messages;
  return [];
}

function normalizeNeverlaMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.id != null ? raw.id
           : raw.message_id != null ? raw.message_id
           : raw._id != null ? raw._id
           : raw.uid != null ? raw.uid
           : raw.received_at != null ? raw.received_at
           : null;
  if (id == null) return null;

  return {
    id,
    from:    raw.from || raw.sender || raw.from_address || raw.from_email || raw.fromAddress || '',
    subject: raw.subject || raw.title || '',
    snippet: raw.snippet || raw.preview || raw.body_text || raw.text || raw.body || '',
    _raw:    raw,
  };
}

async function createNeverlaMail() {
  const domain = await fetchNeverlaDomain() || NEVERLA_FALLBACK_DOMAIN;
  const address = `${randomUsername(10)}@${domain}`;

  const baseListUrls = [
    `${NEVERLA_API}/mailbox?address=${encodeURIComponent(address)}`,
    `${NEVERLA_API}/inbox?address=${encodeURIComponent(address)}`,
    `${NEVERLA_API}/messages?address=${encodeURIComponent(address)}`,
  ];

  const baseDetailUrlFactories = [
    (id) => `${NEVERLA_API}/mailbox/message?address=${encodeURIComponent(address)}&id=${encodeURIComponent(id)}`,
    (id) => `${NEVERLA_API}/mailbox/messages/${encodeURIComponent(id)}?address=${encodeURIComponent(address)}`,
    (id) => `${NEVERLA_API}/message?id=${encodeURIComponent(id)}&address=${encodeURIComponent(address)}`,
    (id) => `${NEVERLA_API}/messages/${encodeURIComponent(id)}?address=${encodeURIComponent(address)}`,
    (id) => `${NEVERLA_API}/mailbox/${encodeURIComponent(id)}?address=${encodeURIComponent(address)}`,
  ];

  return {
    provider: 'neverla',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,

    async listMessages() {
      for (const url of baseListUrls) {
        try {
          const data = await fetchJson(url, { headers: BASE_HEADERS });
          const arr = extractMessageArray(data);
          if (arr.length || (data && typeof data === 'object')) {
            return arr.map(normalizeNeverlaMessage).filter(Boolean);
          }
        } catch (_) { /* coba endpoint berikutnya */ }
      }
      return [];
    },

    /* v26: return OBJEK penuh, bukan cuma string */
    async fetchMessageContent(id, downloadUrl, message) {
      // 1. Inline dari raw message
      if (message && message._raw) {
        try {
          const body = collectBodyFromObject(message._raw);
          if (!isEffectivelyEmpty(body)) {
            return { body, raw: message._raw };
          }
        } catch (_) { /* lanjut */ }
      }

      // 2. Endpoint detail
      for (const factory of baseDetailUrlFactories) {
        const url = factory(id);
        try {
          const data = await fetchJson(url, { headers: BASE_HEADERS });
          const body = collectBodyFromObject(data);
          if (!isEffectivelyEmpty(body)) {
            return { body, raw: data };
          }
        } catch (_) { /* coba url berikutnya */ }
      }

      // 3. Fallback re-fetch list
      for (const url of baseListUrls) {
        try {
          const data = await fetchJson(url, { headers: BASE_HEADERS });
          const arr = extractMessageArray(data);
          const target = arr.find(m => {
            if (!m || typeof m !== 'object') return false;
            const mid = m.id != null ? m.id
                      : m.message_id != null ? m.message_id
                      : m._id != null ? m._id
                      : m.uid;
            return mid === id;
          });
          if (target) {
            const body = collectBodyFromObject(target);
            if (!isEffectivelyEmpty(body)) {
              return { body, raw: target };
            }
          }
        } catch (_) { /* next */ }
      }

      return { body: '', raw: null };
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 10 — POLLING INBOX
   ═══════════════════════════════════════════════════════════════════════════ */
async function pollProvider(account, deadline, state, log) {
  const { seen, bodyAttempts } = state;
  let lastErrorLoggedAt = 0;

  while (Date.now() < deadline) {
    let messages = [];
    try {
      messages = await account.listMessages();
    } catch (error) {
      if (Date.now() - lastErrorLoggedAt > 10000) {
        log.push({ step: 'warn', message: `Poll ${account.provider}: ${error.message}`, at: isoNow() });
        lastErrorLoggedAt = Date.now();
      }
    }

    const candidates = [];
    for (const message of messages) {
      if (!message || message.id == null) continue;
      const key = `${account.provider}:${message.id}`;
      if (seen.has(key)) continue;

      const analysis = analyzeEmail(message);
      if (analysis.score < 0) {
        seen.add(key);
        log.push({
          step: 'poll',
          message: `Skip "${String(message.subject || '?').slice(0, 55)}" — ${analysis.reason}`,
          at: isoNow(),
        });
        continue;
      }
      candidates.push({ message, analysis });
    }

    candidates.sort((a, b) => b.analysis.score - a.analysis.score);

    for (const { message, analysis } of candidates) {
      const key = `${account.provider}:${message.id}`;
      const attempts = bodyAttempts.get(key) || 0;

      log.push({
        step: 'poll',
        message: `Kandidat (score ${analysis.score}${attempts ? `, attempt ${attempts}` : ''}): "${String(message.subject || '?').slice(0, 55)}"`,
        at: isoNow(),
      });

      let result = { body: '', raw: null };
      try {
        result = await account.fetchMessageContent(message.id, message.downloadUrl, message);
      } catch (error) {
        log.push({ step: 'warn', message: `Fetch msg ${message.id}: ${error.message}`, at: isoNow() });
        bodyAttempts.set(key, (bodyAttempts.get(key) || 0) + 1);
        continue;
      }

      let body = result.body;

      if (isEffectivelyEmpty(body)) {
        for (let retry = 1; retry <= CONFIG.emptyBodyInlineRetries; retry++) {
          if (Date.now() >= deadline) break;
          bodyAttempts.set(key, (bodyAttempts.get(key) || 0) + 1);
          log.push({
            step: 'warn',
            message: `Body kosong (${retry}/${CONFIG.emptyBodyInlineRetries}), retry fetch dalam ${CONFIG.emptyBodyInlineDelayMs}ms`,
            at: isoNow(),
          });
          await sleep(CONFIG.emptyBodyInlineDelayMs);
          try {
            result = await account.fetchMessageContent(message.id, message.downloadUrl, message);
            body = result.body;
          } catch (_) { /* abaikan */ }
          if (!isEffectivelyEmpty(body)) break;
        }
      }

      if (isEffectivelyEmpty(body)) {
        const totalAttempts = (bodyAttempts.get(key) || 0) + 1;
        bodyAttempts.set(key, totalAttempts);
        const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 300);

        if (totalAttempts < CONFIG.maxBodyAttemptsPerEmail) {
          log.push({
            step: 'warn',
            message: `Body tetap kosong (attempt ${totalAttempts}/${CONFIG.maxBodyAttemptsPerEmail}). Preview: ${preview || '<empty>'}. Akan dicoba lagi.`,
            at: isoNow(),
          });
          continue;
        }

        seen.add(key);
        log.push({
          step: 'warn',
          message: `Body tetap kosong setelah ${totalAttempts} percobaan. Preview: ${preview || '<empty>'}. Menyerah untuk email ini.`,
          at: isoNow(),
        });
        continue;
      }

      /* v26: extractOobCode menerima body + raw */
      const oobCode = extractOobCode(body) || extractOobCode(result.raw);

      if (oobCode) {
        seen.add(key);
        log.push({
          step: 'extract',
          message: `oobCode ditemukan via ${account.provider}: ${oobCode.slice(0, 14)}...`,
          at: isoNow(),
        });
        return { oobCode, message, account };
      }

      const totalAttempts = (bodyAttempts.get(key) || 0) + 1;
      bodyAttempts.set(key, totalAttempts);
      const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 300);

      if (totalAttempts < CONFIG.maxBodyAttemptsPerEmail) {
        log.push({
          step: 'warn',
          message: `Body ada tapi oobCode belum ditemukan (attempt ${totalAttempts}/${CONFIG.maxBodyAttemptsPerEmail}). Preview: ${preview}. Akan dicoba lagi.`,
          at: isoNow(),
        });
        continue;
      }

      seen.add(key);
      log.push({
        step: 'warn',
        message: `Tidak ada oobCode setelah ${totalAttempts} percobaan. Preview: ${preview}. Menyerah untuk email ini.`,
        at: isoNow(),
      });
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const interval = account.pollIntervalMs || CONFIG.pollIntervalMs;
    await sleep(Math.min(interval, remaining));
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 11 — HANDLER UTAMA POST /api/auto (v26)
   ═══════════════════════════════════════════════════════════════════════════ */
router.post('/', async (req, res) => {
  const log = [];
  const pushLog = (step, message) => log.push({ step, message, at: isoNow() });

  const startedAt = Date.now();
  const deadline = startedAt + CONFIG.totalBudgetMs;

  if (LIB_LOAD_ERROR) {
    return res.status(500).json({
      success: false,
      message: `Modul lib gagal dimuat: ${LIB_LOAD_ERROR}. Pastikan lib/auth.js, lib/errors.js, lib/stats.js sudah di-rename.`,
      log: [],
      durationMs: 0,
    });
  }

  try {
    pushLog(
      'init',
      `Auto mode v26 (hardcore oobCode extractor) dimulai (budget ${toSeconds(CONFIG.totalBudgetMs)}s)`
    );

    const state = { seen: new Set(), bodyAttempts: new Map() };
    let found = null;

    /* ── STEP 1: Buat email Neverla ─────────────────────────────────────── */
    let account = null;
    try {
      account = await createNeverlaMail();
      pushLog('email', `Email siap (neverla): ${account.address}`);
    } catch (error) {
      const msg = `Neverla gagal buat email: ${error.message}`;
      pushLog('error', msg);
      return res.json({ success: false, message: msg, log, durationMs: Date.now() - startedAt });
    }

    /* ── STEP 2: Kirim magic link Firebase ──────────────────────────────── */
    let linkSent = false;
    for (let attempt = 1; attempt <= CONFIG.sendLinkAttempts; attempt++) {
      if (deadline - Date.now() - CONFIG.reserveAuthMs < 3000) {
        pushLog('warn', 'Budget habis sebelum mengirim magic link');
        break;
      }
      try {
        const result = await auth.link(account.address);
        if (result && result.ok) {
          linkSent = true;
          pushLog('link', `Magic link terkirim${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
          break;
        }
        pushLog(
          'warn',
          `Neverla link attempt ${attempt} ditolak: ${friendlyFirebaseError((result && result.why) || 'unknown')}`
        );
      } catch (error) {
        pushLog('warn', `Neverla link attempt ${attempt} error: ${error.message}`);
      }
      if (attempt < CONFIG.sendLinkAttempts) await sleep(800);
    }

    if (!linkSent) {
      const msg = 'Gagal mengirim magic link Firebase via Neverla setelah beberapa percobaan.';
      pushLog('error', msg);
      return res.json({ success: false, message: msg, log, durationMs: Date.now() - startedAt });
    }

    /* ── STEP 3: Polling inbox Neverla ──────────────────────────────────── */
    const grace = 1500;
    pushLog('poll', `Menunggu ${grace}ms untuk antrean Firebase...`);
    await sleep(grace);

    const timeLeft = Math.max(0, deadline - Date.now() - CONFIG.reserveAuthMs);
    const pollBudget = Math.min(timeLeft, CONFIG.maxPollPerProviderMs);
    const pollDeadline = Math.min(deadline - CONFIG.reserveAuthMs, Date.now() + pollBudget);

    pushLog('poll', `Menunggu email (${toSeconds(pollBudget)}s, neverla)...`);

    try {
      found = await pollProvider(account, pollDeadline, state, log);
    } catch (error) {
      pushLog('warn', `Poll neverla error: ${error.message}`);
      found = null;
    }

    if (!found) {
      const elapsed = toSeconds(Date.now() - startedAt);
      const msg = `Email verifikasi tidak diterima dari Neverla dalam ${elapsed}s. Coba lagi, naikkan AUTO_TOTAL_BUDGET_MS, atau gunakan Manual Mode.`;
      pushLog('error', msg);
      return res.json({ success: false, message: msg, log, durationMs: Date.now() - startedAt });
    }

    /* ── STEP 4: Verifikasi oobCode Firebase ────────────────────────────── */
    const finalEmail = found.account.address;
    const finalProvider = found.account.provider;

    pushLog('verify', `Memverifikasi oobCode (${found.oobCode.slice(0, 12)}...)`);

    let verification = null;
    try {
      verification = await auth.auth(finalEmail, found.oobCode);
    } catch (error) {
      pushLog('error', `auth.auth exception: ${error.message}`);
      return res.json({ success: false, message: error.message, log, durationMs: Date.now() - startedAt });
    }

    if (!verification || !verification.ok) {
      const msg = friendlyFirebaseError((verification && verification.why) || 'verifikasi gagal');
      pushLog('error', `Verifikasi gagal: ${msg}`);
      return res.json({ success: false, message: msg, log, durationMs: Date.now() - startedAt });
    }

    pushLog('verify', 'Verifikasi berhasil');
    pushLog('premium', 'Mengaktifkan premium...');

    /* ── STEP 5: Aktivasi premium ───────────────────────────────────────── */
    let premium;
    try {
      premium = await auth.pro(verification.id);
    } catch (error) {
      premium = { ok: false, why: error.message || 'auth.pro exception', order: null };
    }

    let stats;
    try {
      stats = premium.ok ? incrementStats() : getStats();
    } catch (_) {
      stats = { total: 0, today: 0 };
    }

    const now = new Date();
    const until = new Date(now);
    until.setFullYear(until.getFullYear() + 1);

    if (premium.ok) pushLog('done', `Premium aktif! order: ${premium.order}`);
    else pushLog('warn', `Login berhasil, aktivasi premium gagal: ${premium.why}`);

    const inboxUrl = buildInboxUrl(finalEmail);

    /* ── STEP 6: Response (kontrak 100% sama) ───────────────────────────── */
    return res.json({
      success: Boolean(premium.ok),
      message: premium.ok
        ? `Premium aktif untuk ${finalEmail} (via ${finalProvider})`
        : `Login berhasil, tapi aktivasi premium gagal: ${premium.why}`,
      data: {
        stats,
        email: finalEmail,
        provider: finalProvider,
        inboxUrl,
        uid: verification.uid,
        orderId: premium.order || null,
        status: premium.ok ? 'ACTIVE' : 'INACTIVE',
        membershipStatus: premium.ok ? 'PREMIUM_ACTIVE' : 'LOGIN_ONLY',
        planName: 'Alight Motion Pro / Member',
        subscriptionType: 'Yearly VIP License',
        activatedAt: now.toISOString(),
        validUntil: until.toLocaleDateString('id-ID', {
          year: 'numeric', month: 'long', day: 'numeric',
        }),
        idToken: verification.id,
        refreshToken: verification.ref,
        isNewUser: verification.baru,
        premiumError: premium.ok ? null : premium.why,
      },
      log,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    pushLog('error', (error && error.message) || String(error));
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: (error && error.message) || 'Internal error',
        log,
        durationMs: Date.now() - startedAt,
      });
    }
  }
});

module.exports = router;