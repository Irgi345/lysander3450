/*
  app/api/auto/route.js — IRGXYMODS
  Auto activation generator.email.
  ─────────────────────────────────────────────────────────────
  Perbaikan (tanpa menambah dependency di package.json):
    • WebSocket pakai globalThis.WebSocket (Node 22+, built-in),
      atau require('ws') jika kebetulan terpasang.
    • Fallback HTTP polling ke /inbox3/ (bukan GET / yang sudah SPA).
    • Tidak crash saat load (semua require WebSocket opsional).
    • Log menyertakan versi Node & sumber WebSocket untuk diagnosa.
  ─────────────────────────────────────────────────────────────
*/

'use strict';

const express = require('express');
const axios   = require('axios');
const crypto  = require('crypto');

const router = express.Router();

/* ================================================================
   ENV BUDGET
   ================================================================ */
const AUTO_TOTAL_BUDGET_MS  = Number(process.env.AUTO_TOTAL_BUDGET_MS)  || 45000;
const AUTO_POLL_MAX_MS      = Number(process.env.AUTO_POLL_MAX_MS)      || 30000;
const AUTO_POLL_INTERVAL_MS = Number(process.env.AUTO_POLL_INTERVAL_MS) || 2500;
const AUTO_RESERVE_AUTH_MS  = Number(process.env.AUTO_RESERVE_AUTH_MS)  || 6000;

const GEN_BASE = 'https://generator.email';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';

/* ================================================================
   RESOLVE WEBSOCKET — Node 22+ built-in, lalu modul ws (opsional)
   ================================================================ */
function resolveWebSocketCtor() {
  // 1) Node 22+ built-in WebSocket (undici)
  if (typeof globalThis !== 'undefined' && typeof globalThis.WebSocket === 'function') {
    return { ctor: globalThis.WebSocket, source: 'built-in' };
  }
  // 2) Modul 'ws' (opsional, hanya jika terpasang)
  try {
    const mod = require('ws');
    if (typeof mod === 'function') return { ctor: mod, source: 'ws' };
    if (mod && typeof mod.WebSocket === 'function') return { ctor: mod.WebSocket, source: 'ws' };
  } catch (_) { /* tidak terpasang */ }
  return { ctor: null, source: 'none' };
}

/* ================================================================
   COOKIE JAR
   ================================================================ */
class CookieJar {
  constructor() { this.map = new Map(); }
  set(name, value) { if (name && value != null) this.map.set(String(name), String(value)); }
  header() { return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
  absorb(setCookie) {
    if (!setCookie) return;
    const list = Array.isArray(setCookie) ? setCookie : [setCookie];
    for (const raw of list) {
      const [pair] = String(raw).split(';', 1);
      const idx = pair.indexOf('=');
      if (idx > 0) this.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }
}

/* ================================================================
   GENERATOR.EMAIL CLIENT
   ================================================================ */
class GeneratorEmailClient {
  constructor() {
    this.jar = new CookieJar();
    this.domainsCache = null;
    this.domainsCachedAt = 0;
    this.apiToken = null;
  }

  async _request(url, opts = {}) {
    const method = opts.method || 'GET';
    const headers = {
      'User-Agent': USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      ...(opts.headers || {}),
    };
    const cookie = this.jar.header();
    if (cookie) headers.Cookie = cookie;

    const res = await axios.request({
      url, method, headers,
      data: opts.data,
      timeout: opts.timeout || 15000,
      maxRedirects: 0,
      validateStatus: () => true,
      responseType: 'text',
    });

    this.jar.absorb(res.headers['set-cookie']);

    if (!this.apiToken && typeof res.data === 'string') {
      const m = res.data.match(/<meta\s+name=["']api-token["']\s+content=["']([^"']+)["']/i);
      if (m && m[1]) this.apiToken = m[1].trim();
    }
    return res;
  }

  async getDomains() {
    if (this.domainsCache && Date.now() - this.domainsCachedAt < 300000) {
      return this.domainsCache;
    }

    try { await this._request(GEN_BASE + '/', { timeout: 15000 }); } catch (_) {}

    let domains = [];
    try {
      const res = await this._request(GEN_BASE + '/api/domains.php', {
        headers: {
          'X-API-Token': this.apiToken || '',
          'Origin': GEN_BASE,
          'Referer': GEN_BASE + '/',
          'User-Agent': USER_AGENT,
        },
        timeout: 15000,
      });

      if (res.status >= 200 && res.status < 300) {
        let data = res.data;
        if (typeof data === 'string') { try { data = JSON.parse(data); } catch (_) {} }
        const list = Array.isArray(data)
          ? data
          : (data && Array.isArray(data.domains) ? data.domains : null);
        if (list) domains = list.map(d => (typeof d === 'string' ? d : d && d.domain)).filter(Boolean);
      }
    } catch (_) {}

    if (!domains.length) {
      domains = [
        'evoiceeeee.world', 'cunan.store', 'xmen.work', 'navermx.com',
        'ggezme.shop', 'fastnodo.click', 'hiverun.io', 'quicksend17.click',
        'hjvj.beer', 'gmaail.icu', 'qwertyhandsome.net', 'cuongaquarium.com',
        'a-ay.com', 'yongdan-hstn.best', 'ktzu.tech',
      ];
    }

    this.domainsCache = [...new Set(domains)];
    this.domainsCachedAt = Date.now();
    return this.domainsCache;
  }

  async createInbox() {
    const domains = await this.getDomains();
    if (!domains.length) throw new Error('Tidak ada domain aktif dari generator.email');

    const domain = domains[Math.floor(Math.random() * domains.length)];
    const username = 'u' + crypto.randomBytes(5).toString('hex');

    this.jar.set('inbox_ctx', encodeURIComponent(`${domain}/${username}/`));
    this.jar.set('inbox_n', '8');

    const res = await this._request(GEN_BASE + '/', { timeout: 15000 });
    if (res.status >= 400 && res.status !== 503) {
      throw new Error(`generator.email HTTP ${res.status} saat inisialisasi inbox`);
    }

    return { email: `${username}@${domain}`, username, domain };
  }

  async getMessageHtml(email, msgId) {
    const [user, domain] = String(email).split('@');
    const ctx = msgId ? `${domain}/${user}/${msgId}` : `${domain}/${user}/`;
    this.jar.set('inbox_ctx', encodeURIComponent(ctx));

    const res = await this._request(GEN_BASE + '/', { timeout: 15000 });
    if (res.status >= 400) throw new Error(`generator.email HTTP ${res.status} saat baca pesan`);
    return String(res.data || '');
  }

  /* Fallback HTTP polling via /inbox3/ */
  async fetchInbox3(email) {
    const [user, domain] = String(email).split('@');
    this.jar.set('inbox_ctx', encodeURIComponent(`${domain}/${user}/`));

    const res = await this._request(GEN_BASE + '/inbox3/', {
      headers: { 'Referer': GEN_BASE + '/' },
      timeout: 15000,
    });

    if (res.status === 503) throw new Error('Anti-bot 503 pada /inbox3/');
    if (res.status >= 400) throw new Error(`/inbox3/ HTTP ${res.status}`);
    return String(res.data || '');
  }
}

/* ================================================================
   UTILITAS
   ================================================================ */
const nowIso  = () => new Date().toISOString();
const makeLog = (step, message) => ({ step, message, at: nowIso() });

function analyzeEmail(msg) {
  const subject = String(msg.subject || '').toLowerCase();
  const sender  = String(msg.sender || '').toLowerCase();
  const skip = [/welcome to /, /thank you for (using|joining)/, /newsletter/, /getting started/, /account confirmation/];
  if (skip.some(re => re.test(subject) || re.test(sender))) return { skip: true, score: 0 };
  let score = 0;
  if (/firebase/.test(subject) || /firebase/.test(sender)) score += 10;
  if (/alight/.test(subject) || /alight/.test(sender)) score += 10;
  if (/magic link|sign.?in|verification|verify|confirmation|oobcode/.test(subject)) score += 5;
  if (/no-?reply|noreply/.test(sender)) score += 2;
  return { skip: false, score };
}

function extractMagicLink(html) {
  if (!html) return null;
  const d = String(html)
    .replace(/&amp;/g, '&')
    .replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/=3D/gi, '=').replace(/=\r?\n/g, '');
  let m = d.match(/https?:\/\/[^\s"'<>]*oobCode[^\s"'<>]*/i); if (m) return m[0];
  m = d.match(/"oobCode"\s*:\s*"([^"]+)"/i);                 if (m) return m[1];
  m = d.match(/oobCode=([A-Za-z0-9_-]+)/i);                  if (m) return m[1];
  return null;
}

function buildInternalUrl(req, pathname) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0].trim();
  const host  = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}${pathname}`;
}

async function internalPost(req, pathname, body) {
  const res = await axios.post(buildInternalUrl(req, pathname), body, {
    headers: { 'content-type': 'application/json' },
    timeout: 20000,
    validateStatus: () => true,
  });
  return res.data;
}

/* ================================================================
   WEBSOCKET WAIT — pakai built-in (Node 22+) atau modul ws
   ================================================================ */
function waitForMailWs(email, client, deadline, seenIds, log) {
  const wsResolve = resolveWebSocketCtor();
  if (!wsResolve.ctor) {
    log.push(makeLog('warn',
      'WebSocket tidak tersedia. Node ' + process.version +
      ' tanpa modul ws. Upgrade ke Node 22+ di Vercel atau install ws.'
    ));
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => { if (!settled) { settled = true; resolve(val); } };

    const wsUrl = `wss://generator.email/notificon/ws?email=${encodeURIComponent(email)}`;
    let ws;

    try {
      if (wsResolve.source === 'ws') {
        ws = new wsResolve.ctor(wsUrl, {
          headers: { 'User-Agent': USER_AGENT, 'Origin': 'https://generator.email' },
        });
      } else {
        ws = new wsResolve.ctor(wsUrl);
        try { ws.binaryType = 'text'; } catch (_) {}
      }
    } catch (err) {
      log.push(makeLog('warn', 'Gagal membuat WebSocket: ' + (err && err.message)));
      return finish(null);
    }

    const timer = setTimeout(() => {
      try { ws.close && ws.close(); ws.terminate && ws.terminate(); } catch (_) {}
      finish(null);
    }, Math.max(0, deadline - Date.now()));

    const onMessage = async (raw) => {
      try {
        const text = typeof raw === 'string' ? raw : String(raw);
        const msg = JSON.parse(text);
        if (msg && msg.link) {
          const id = String(msg.link).split('/').pop();
          if (!seenIds.has(id)) {
            seenIds.add(id);
            log.push(makeLog('mail', `Sinyal email baru (id: ${id})`));
            try {
              const html = await client.getMessageHtml(email, id);
              const link = extractMagicLink(html);
              if (link) {
                clearTimeout(timer);
                try { ws.close && ws.close(); ws.terminate && ws.terminate(); } catch (_) {}
                finish(link);
              } else {
                log.push(makeLog('extract', 'Email diterima tapi tidak ada oobCode'));
              }
            } catch (err) {
              log.push(makeLog('warn', 'Gagal baca pesan via WS: ' + (err && err.message)));
            }
          }
        }
      } catch (_) { /* pesan bukan JSON */ }
    };

    if (wsResolve.source === 'ws') {
      ws.on('open',  () => log.push(makeLog('poll', 'WebSocket terhubung (' + wsResolve.source + ')…')));
      ws.on('message', onMessage);
      ws.on('error', (err) => {
        log.push(makeLog('warn', 'WebSocket error: ' + (err && err.message)));
        clearTimeout(timer); finish(null);
      });
      ws.on('close', () => { clearTimeout(timer); finish(null); });
    } else {
      ws.addEventListener('open',  () => log.push(makeLog('poll', 'WebSocket terhubung (built-in)…')));
      ws.addEventListener('message', (ev) => onMessage(ev && ev.data));
      ws.addEventListener('error', (ev) => {
        log.push(makeLog('warn', 'WebSocket error: ' + (ev && ev.message || 'unknown')));
        clearTimeout(timer); finish(null);
      });
      ws.addEventListener('close', () => { clearTimeout(timer); finish(null); });
    }
  });
}

/* ================================================================
   HTTP FALLBACK via /inbox3/
   ================================================================ */
async function waitForMailInbox3(email, client, deadline, pollInterval, seenIds, log) {
  while (Date.now() < deadline) {
    let html = '';
    try {
      html = await client.fetchInbox3(email);
    } catch (err) {
      log.push(makeLog('warn', 'Fallback /inbox3/ gagal: ' + (err && err.message)));
    }

    const rowRe = /onclick="loadInboxClientSide\('([^']+)'\)"/g;
    let m;
    while ((m = rowRe.exec(html)) !== null) {
      const link = m[1].trim();
      const id = link.split('/').pop();
      if (!seenIds.has(id)) {
        seenIds.add(id);
        log.push(makeLog('mail', `Fallback menemukan pesan (id: ${id})`));
        try {
          const msgHtml = await client.getMessageHtml(email, id);
          const magicLink = extractMagicLink(msgHtml);
          if (magicLink) return magicLink;
        } catch (err) {
          log.push(makeLog('warn', 'Gagal baca pesan fallback: ' + (err && err.message)));
        }
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(r => setTimeout(r, Math.min(pollInterval, remaining)));
  }
  return null;
}

/* ================================================================
   HANDLER POST /api/auto
   ================================================================ */
router.post('/', async (req, res) => {
  const startedAt = Date.now();
  const log = [];
  const client = new GeneratorEmailClient();
  const deadline     = startedAt + AUTO_TOTAL_BUDGET_MS;
  const pollDeadline = Math.min(deadline, startedAt + AUTO_POLL_MAX_MS);

  const wsInfo = resolveWebSocketCtor();
  log.push(makeLog('init',
    `Memulai aktivasi otomatis · Node ${process.version} · WebSocket: ${wsInfo.source}`
  ));

  try {
    // 1) Buat alamat email
    log.push(makeLog('email', 'Membuat alamat inbox di generator.email…'));
    const inbox = await client.createInbox();
    const email = inbox.email;
    log.push(makeLog('email', `Inbox dibuat: ${email} (domain: ${inbox.domain})`));

    // 2) Kirim magic link
    log.push(makeLog('send', `Mengirim magic link ke ${email}…`));
    const sendResult = await internalPost(req, '/api/send-link', { email });
    if (!sendResult || !sendResult.success) {
      throw new Error('Gagal mengirim magic link: ' + (sendResult && sendResult.message ? sendResult.message : 'respons tidak valid'));
    }
    log.push(makeLog('send', 'Magic link terkirim'));

    // 3) Tangkap magic link — WS dulu, fallback /inbox3/
    log.push(makeLog('poll', 'Menunggu email masuk di inbox…'));
    const seenIds = new Set();

    let magicLink = null;

    if (wsInfo.ctor) {
      magicLink = await waitForMailWs(email, client, pollDeadline, seenIds, log);
    }

    if (!magicLink) {
      log.push(makeLog('poll', 'Fallback HTTP polling /inbox3/…'));
      const remaining = Math.max(0, pollDeadline - Date.now());
      if (remaining > 1000) {
        magicLink = await waitForMailInbox3(email, client, pollDeadline, AUTO_POLL_INTERVAL_MS, seenIds, log);
      }
    }

    if (!magicLink) {
      throw new Error(
        'Tidak menemukan magic link dalam batas waktu. ' +
        (wsInfo.ctor
          ? 'WebSocket aktif tapi tidak ada sinyal email masuk — cek koneksi/rate-limit generator.email.'
          : 'WebSocket tidak tersedia: butuh Node 22+ (built-in) atau install modul ws.')
      );
    }

    // 4) Verifikasi
    if (deadline - Date.now() < 1500) throw new Error('Sisa waktu tidak cukup untuk verifikasi');
    log.push(makeLog('verify', 'Memverifikasi magic link…'));
    const verifyResult = await internalPost(req, '/api/verify-link', { email, magicLink });
    if (!verifyResult || !verifyResult.success || !verifyResult.data) {
      throw new Error('Verifikasi gagal: ' + (verifyResult && verifyResult.message ? verifyResult.message : 'respons tidak valid'));
    }
    log.push(makeLog('verify', 'Verifikasi berhasil'));

    // 5) Sukses
    const data = {
      ...verifyResult.data,
      email,
      provider: 'generator.email',
      inboxUrl: `https://generator.email/${inbox.domain}/${inbox.username}`,
    };
    const durationMs = Date.now() - startedAt;
    log.push(makeLog('done', `Aktivasi selesai dalam ${durationMs}ms`));

    return res.status(200).json({ success: true, message: 'Aktivasi premium berhasil', data, log, durationMs });
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    log.push(makeLog('error', err.message || 'Terjadi kesalahan'));
    return res.status(200).json({ success: false, message: err.message || 'Aktivasi otomatis gagal', data: null, log, durationMs });
  }
});

module.exports = router;
