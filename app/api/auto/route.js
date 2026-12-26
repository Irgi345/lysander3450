/*
  ╔══════════════════════════════════════════════════════════════════════════╗
  ║  IRGXYMODS — AUTO PREMIUM ENGINE                                         ║
  ║  File        : app/api/auto/route.js                                     ║
  ║  Endpoint    : POST /api/auto                                            ║
  ║  Version     : 28.0.0 — GENERATOR.EMAIL (BTC MOD)                        ║
  ╠══════════════════════════════════════════════════════════════════════════╣
  ║  Provider    : Generator.email (domain @btcmod.com)                      ║
  ║  Metode      : Scraping HTML dengan cookie inbox_ctx (domain/user/)      ║
  ║  Fitur       : Multi-pass oobCode extraction, retry, failover endpoint   ║
  ║  Kontrak     : Response POST /api/auto 100% sama                         ║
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
  emptyBodyInlineRetries:  readInt('AUTO_EMPTY_BODY_RETRIES', 5, 1, 6),
  emptyBodyInlineDelayMs:  readInt('AUTO_EMPTY_BODY_RETRY_MS', 2500, 1500, 6000),
  maxBodyAttemptsPerEmail: readInt('AUTO_MAX_BODY_ATTEMPTS', 10, 4, 20),
  minPollBudgetMs:         readInt('AUTO_MIN_POLL_BUDGET_MS', 10000, 5000, 20000),
};

const EMAIL_DOMAIN = String(process.env.AUTO_GENERATOR_DOMAIN || 'btcmod.com').trim().toLowerCase();
const GENERATOR_BASE = 'https://generator.email';

const BASE_HEADERS = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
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
  const first = letters[crypto.randomInt(letters.length)];
  let out = first;
  for (let i = 1; i < len; i++) {
    out += alnum[crypto.randomInt(alnum.length)];
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 4 — INBOX URL
   ═══════════════════════════════════════════════════════════════════════════ */
function buildInboxUrl(address) {
  const e = encodeURIComponent(String(address || ''));
  return `https://generator.email/${e}`;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 5 — HTTP HELPER DENGAN COOKIE
   ═══════════════════════════════════════════════════════════════════════════ */
async function fetchWithCookies(url, inboxCtx, options = {}, timeoutMs = CONFIG.fetchTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch (_) { /* noop */ } }, timeoutMs);

  const headers = { ...BASE_HEADERS, ...(options.headers || {}) };
  const cookies = [];
  if (inboxCtx) cookies.push(`inbox_ctx=${encodeURIComponent(inboxCtx)}`);
  cookies.push('inbox_n=8');
  headers.cookie = cookies.join('; ');

  try {
    const response = await fetch(url, { ...options, headers, signal: controller.signal, redirect: 'manual' });
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      text: text || '',
      location: response.headers.get('location') || null,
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

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 6 — HTML PARSER & EKSTRAKSI
   ═══════════════════════════════════════════════════════════════════════════ */
function cleanInline(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* Parse daftar pesan dari HTML generator.email (inbox8) */
function parseInboxHtml(html) {
  const messages = [];
  const rowRe = /onclick="loadInboxClientSide\('([^']+)'\)"\s+class="([^"]*)"/g;
  let m;
  while ((m = rowRe.exec(html)) !== null) {
    const link = m[1].trim().replace(/^\/+|\/+$/g, '');
    const rowClass = m[2] || '';
    const segment = html.slice(rowRe.lastIndex, rowRe.lastIndex + 2500);

    const field = (cls) => {
      const re = new RegExp(`class="[^"]*\\b${cls}\\b[^"]*">([\\s\\S]*?)<`, 'i');
      const match = segment.match(re);
      return match ? cleanInline(match[1]) : '';
    };

    const id = link.split('/').pop();
    if (!id) continue;

    messages.push({
      id,
      link,
      from: field('from_div_45g45gg') || field('from'),
      subject: field('subj_div_45g45gg') || field('subject'),
      snippet: '',
      unread: rowClass.includes('list-group-item-success'),
    });
  }
  return messages;
}

/* Parse isi pesan detail dari HTML generator.email */
function parseMessageHtml(html) {
  const marker = html.match(/<div[^>]*id="mail-summary-body"[^>]*>/);
  if (!marker) return { body: '', links: [], subject: '', from: '' };

  const summaryHtml = html.slice(marker.index);

  const headerAfter = (label) => {
    const m = summaryHtml.match(new RegExp(`<span[^>]*>${label}:\\s*</span>\\s*<span[^>]*>([\\s\\S]*?)<`, 'i'));
    return m ? cleanInline(m[1]) : '';
  };

  let sender = headerAfter('From');
  const to = headerAfter('To');

  const subjectMatch = summaryHtml.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const subject = subjectMatch ? cleanInline(subjectMatch[1]) : '';

  const bodyMarker = summaryHtml.match(/<div[^>]*class="[^"]*\bmess_bodiyy\b[^"]*"[^>]*>/);
  let bodyHtml = '';
  if (bodyMarker) {
    const start = bodyMarker.index + bodyMarker[0].length;
    let depth = 1;
    let pos = start;
    while (depth > 0 && pos < summaryHtml.length) {
      const nextOpen = summaryHtml.indexOf('<div', pos);
      const nextClose = summaryHtml.indexOf('</div>', pos);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) { depth++; pos = nextOpen + 4; }
      else { depth--; pos = nextClose + 6; }
    }
    bodyHtml = summaryHtml.slice(start, pos - 6).trim();
  }

  const bodyText = htmlToText(bodyHtml);

  const links = [];
  const linkRe = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let lm;
  while ((lm = linkRe.exec(bodyHtml)) !== null) {
    const url = decodeEntities(lm[1]).trim();
    const text = cleanInline(decodeEntities(lm[2]));
    if (url && !url.startsWith('#')) links.push({ url, text });
  }

  return { body: bodyText || bodyHtml, bodyHtml, links, subject, from: sender, to };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 7 — EKSTRAKSI oobCode MULTI-PASS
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
function sanitizeOobCode(raw) {
  const cleaned = String(raw).replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.length >= 10 ? cleaned : null;
}

function extractOobCode(input) {
  const base = String(input || '');
  if (!base) return null;

  const variants = new Set([base]);
  const qp = decodeQuotedPrintable(base);
  variants.add(qp);
  const htmlDecoded = decodeHtmlEntities(qp);
  variants.add(htmlDecoded);
  const unescaped = htmlDecoded.replace(/\\\//g, '/').replace(/\\u003d/gi, '=').replace(/\\u0026/gi, '&');
  variants.add(unescaped);
  variants.add(decodeUrlRepeated(unescaped, 6));
  variants.add(decodeUrlRepeated(base, 6));
  variants.add(decodeUrlRepeated(qp, 6));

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
  }

  // Fallback: parse URL query
  const urls = base.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  for (const url of urls) {
    if (!/firebaseapp\.com|web\.app|alightcreative/i.test(url)) continue;
    try {
      const u = new URL(url);
      const code = u.searchParams.get('oobCode');
      if (code) { const clean = sanitizeOobCode(code); if (clean) return clean; }
    } catch (_) { /* lanjut */ }
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 8 — PROVIDER TUNGGAL: GENERATOR.EMAIL
   ═══════════════════════════════════════════════════════════════════════════ */
function createGeneratorEmail() {
  const username = randomUsername(10);
  const address = `${username}@${EMAIL_DOMAIN}`;
  const inboxCtxList = `${EMAIL_DOMAIN}/${username}/`;

  return {
    provider: 'generator.email',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,

    async listMessages() {
      const res = await fetchWithCookies(`${GENERATOR_BASE}/`, inboxCtxList);
      if (!res.ok) {
        throw new Error(`generator.email list HTTP ${res.status}`);
      }
      return parseInboxHtml(res.text);
    },

    async fetchMessageContent(id) {
      const ctxMsg = `${EMAIL_DOMAIN}/${username}/${id}`;
      const res = await fetchWithCookies(`${GENERATOR_BASE}/`, ctxMsg);
      if (!res.ok) {
        return { body: '', raw: null };
      }
      const parsed = parseMessageHtml(res.text);
      const bodyParts = [];
      if (parsed.body) bodyParts.push(parsed.body);
      if (parsed.bodyHtml) {
        bodyParts.push(parsed.bodyHtml);
        // Ekstrak href dari bodyHtml
        const hrefRe = /href="([^"]+)"/gi;
        let hm;
        while ((hm = hrefRe.exec(parsed.bodyHtml)) !== null) {
          bodyParts.push(decodeEntities(hm[1]));
        }
      }
      // Sertakan link yang sudah di-parse
      for (const link of parsed.links) {
        bodyParts.push(link.url);
      }
      const body = bodyParts.filter(Boolean).join('\n');
      return { body, raw: parsed };
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 9 — POLLING INBOX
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

      // Analisis sederhana: skip welcome
      const subj = String(message.subject || '').toLowerCase();
      if (/welcome|thank you|random user|verify your/i.test(subj)) {
        seen.add(key);
        log.push({ step: 'poll', message: `Skip "${String(message.subject || '?').slice(0, 55)}" — email sistem`, at: isoNow() });
        continue;
      }

      candidates.push({ message });
    }

    for (const { message } of candidates) {
      const key = `${account.provider}:${message.id}`;
      const attempts = bodyAttempts.get(key) || 0;

      log.push({
        step: 'poll',
        message: `Kandidat (attempt ${attempts + 1}): "${String(message.subject || '?').slice(0, 55)}"`,
        at: isoNow(),
      });

      let result = { body: '', raw: null };
      try {
        result = await account.fetchMessageContent(message.id);
      } catch (error) {
        log.push({ step: 'warn', message: `Fetch msg ${message.id}: ${error.message}`, at: isoNow() });
        bodyAttempts.set(key, (bodyAttempts.get(key) || 0) + 1);
        continue;
      }

      let body = result.body;

      if (!body || body.trim().length < 20) {
        for (let retry = 1; retry <= CONFIG.emptyBodyInlineRetries; retry++) {
          if (Date.now() >= deadline) break;
          bodyAttempts.set(key, (bodyAttempts.get(key) || 0) + 1);
          log.push({ step: 'warn', message: `Body kosong (${retry}/${CONFIG.emptyBodyInlineRetries}), retry dalam ${CONFIG.emptyBodyInlineDelayMs}ms`, at: isoNow() });
          await sleep(CONFIG.emptyBodyInlineDelayMs);
          try {
            result = await account.fetchMessageContent(message.id);
            body = result.body;
          } catch (_) { /* abaikan */ }
          if (body && body.trim().length >= 20) break;
        }
      }

      if (!body || body.trim().length < 20) {
        const totalAttempts = (bodyAttempts.get(key) || 0) + 1;
        bodyAttempts.set(key, totalAttempts);
        if (totalAttempts < CONFIG.maxBodyAttemptsPerEmail) {
          log.push({ step: 'warn', message: `Body tetap kosong (attempt ${totalAttempts}/${CONFIG.maxBodyAttemptsPerEmail})`, at: isoNow() });
          continue;
        }
        seen.add(key);
        log.push({ step: 'warn', message: `Body kosong setelah ${totalAttempts} percobaan. Menyerah.`, at: isoNow() });
        continue;
      }

      const oobCode = extractOobCode(body);

      if (oobCode) {
        seen.add(key);
        log.push({ step: 'extract', message: `oobCode ditemukan: ${oobCode.slice(0, 14)}...`, at: isoNow() });
        return { oobCode, message, account };
      }

      const totalAttempts = (bodyAttempts.get(key) || 0) + 1;
      bodyAttempts.set(key, totalAttempts);
      const preview = body.replace(/\s+/g, ' ').slice(0, 300);

      if (totalAttempts < CONFIG.maxBodyAttemptsPerEmail) {
        log.push({ step: 'warn', message: `Body ada tapi oobCode belum ditemukan (attempt ${totalAttempts}/${CONFIG.maxBodyAttemptsPerEmail}). Preview: ${preview}.`, at: isoNow() });
        continue;
      }

      seen.add(key);
      log.push({ step: 'warn', message: `Tidak ada oobCode setelah ${totalAttempts} percobaan. Preview: ${preview}. Menyerah.`, at: isoNow() });
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const interval = account.pollIntervalMs || CONFIG.pollIntervalMs;
    await sleep(Math.min(interval, remaining));
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 10 — HANDLER UTAMA POST /api/auto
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
    pushLog('init', `Auto mode v28 (generator.email @${EMAIL_DOMAIN}) dimulai (budget ${toSeconds(CONFIG.totalBudgetMs)}s)`);

    const state = { seen: new Set(), bodyAttempts: new Map() };
    let found = null;

    /* ── STEP 1: Buat email ─────────────────────────────────────────────── */
    const account = createGeneratorEmail();
    pushLog('email', `Email siap: ${account.address}`);

    /* ── STEP 2: Kirim magic link ───────────────────────────────────────── */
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
        pushLog('warn', `Link attempt ${attempt} ditolak: ${friendlyFirebaseError((result && result.why) || 'unknown')}`);
      } catch (error) {
        pushLog('warn', `Link attempt ${attempt} error: ${error.message}`);
      }
      if (attempt < CONFIG.sendLinkAttempts) await sleep(800);
    }

    if (!linkSent) {
      const msg = 'Gagal mengirim magic link Firebase.';
      pushLog('error', msg);
      return res.json({ success: false, message: msg, log, durationMs: Date.now() - startedAt });
    }

    /* ── STEP 3: Polling inbox ──────────────────────────────────────────── */
    const grace = 1500;
    pushLog('poll', `Menunggu ${grace}ms untuk antrean Firebase...`);
    await sleep(grace);

    const timeLeft = Math.max(0, deadline - Date.now() - CONFIG.reserveAuthMs);
    const pollBudget = Math.min(timeLeft, CONFIG.maxPollPerProviderMs);
    const pollDeadline = Math.min(deadline - CONFIG.reserveAuthMs, Date.now() + pollBudget);

    pushLog('poll', `Menunggu email (${toSeconds(pollBudget)}s)...`);

    try {
      found = await pollProvider(account, pollDeadline, state, log);
    } catch (error) {
      pushLog('warn', `Poll error: ${error.message}`);
      found = null;
    }

    if (!found) {
      const elapsed = toSeconds(Date.now() - startedAt);
      const msg = `Email verifikasi tidak diterima dari generator.email dalam ${elapsed}s. Coba lagi atau gunakan Manual Mode.`;
      pushLog('error', msg);
      return res.json({ success: false, message: msg, log, durationMs: Date.now() - startedAt });
    }

    /* ── STEP 4: Verifikasi oobCode ─────────────────────────────────────── */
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

    /* ── STEP 6: Response ───────────────────────────────────────────────── */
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