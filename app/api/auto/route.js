/*
  app/api/auto/route.js — IRGXYMODS
  Auto activation generator.email (arsitektur 2026: WebSocket + QP decoder).
  ─────────────────────────────────────────────────────────────
  Perbaikan kunci:
    • Decoder Quoted-Printable penuh untuk membongkar =3D & soft break.
    • Ekstraksi oobCode multi-pola (URL, JSON, HTML entity, base64).
    • Pengambilan isi pesan via endpoint internal generator.email.
    • WebSocket + Socket.IO dibuka SEBELUM email dikirim (anti race).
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
const AUTO_TOTAL_BUDGET_MS  = Number(process.env.AUTO_TOTAL_BUDGET_MS)  || 60000;
const AUTO_POLL_MAX_MS      = Number(process.env.AUTO_POLL_MAX_MS)      || 45000;
const AUTO_POLL_INTERVAL_MS = Number(process.env.AUTO_POLL_INTERVAL_MS) || 3000;
const AUTO_RESERVE_AUTH_MS  = Number(process.env.AUTO_RESERVE_AUTH_MS)  || 8000;

const GEN_BASE = 'https://generator.email';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';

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

  /* ============================================================
     Ambil isi pesan — coba endpoint internal lalu fallback root
     ============================================================ */
  async getMessageHtml(email, msgId) {
    const [user, domain] = String(email).split('@');

    // 1) Endpoint internal: GET /{domain}/{user}/{hash}
    const directUrl = `${GEN_BASE}/${domain}/${user}/${msgId}`;
    try {
      const res = await this._request(directUrl, {
        headers: { 'Referer': GEN_BASE + '/' },
        timeout: 15000,
      });
      if (res.status >= 200 && res.status < 400) {
        return String(res.data || '');
      }
    } catch (_) { /* lanjut fallback */ }

    // 2) Fallback: GET / dengan cookie inbox_ctx = domain/user/hash
    this.jar.set('inbox_ctx', encodeURIComponent(`${domain}/${user}/${msgId}`));
    const res = await this._request(GEN_BASE + '/', { timeout: 15000 });
    if (res.status >= 400) throw new Error(`generator.email HTTP ${res.status} saat baca pesan`);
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

/* ================================================================
   DECODER QUOTED-PRINTABLE PENUH
   ================================================================ */
function decodeQuotedPrintable(input) {
  let s = String(input || '');

  // 1) Gabungkan soft line break: =\r\n atau =\n dihapus
  s = s.replace(/=\r?\n/g, '');

  // 2) Decode =XX (hex) → character
  s = s.replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

  // 3) Decode HTML entity umum
  s = s.replace(/&amp;/g, '&')
       .replace(/&#x2F;/gi, '/')
       .replace(/&#47;/g, '/')
       .replace(/&quot;/g, '"')
       .replace(/&#39;/g, "'")
       .replace(/&lt;/g, '<')
       .replace(/&gt;/g, '>');

  return s;
}

/* ================================================================
   EKSTRAKSI OOBCODE MULTI-POLA
   ================================================================ */
function extractMagicLink(rawHtml) {
  if (!rawHtml) return null;

  const candidates = [];

  // Dekode QP penuh
  const decoded = decodeQuotedPrintable(rawHtml);
  candidates.push(decoded);

  // Coba juga versi tanpa decode (jika sudah plain)
  candidates.push(String(rawHtml));

  // Coba decode base64 blok (jika email memakai MIME base64)
  const base64Blocks = String(rawHtml).match(/[A-Za-z0-9+/=\r\n]{40,}/g);
  if (base64Blocks) {
    for (const b64 of base64Blocks.slice(0, 3)) {
      try {
        const cleaned = b64.replace(/\s+/g, '');
        const buf = Buffer.from(cleaned, 'base64');
        const text = buf.toString('utf8');
        if (text && /oobCode/i.test(text)) candidates.push(text);
      } catch (_) {}
    }
  }

  for (const text of candidates) {
    if (!text) continue;

    // 1) URL penuh dengan oobCode
    let m = text.match(/https?:\/\/[^\s"'<>]*oobCode[^\s"'<>]*/i);
    if (m) return m[0];

    // 2) Field JSON "oobCode"
    m = text.match(/"oobCode"\s*:\s*"([^"]+)"/i);
    if (m) return m[1];

    // 3) Pola oobCode=...
    m = text.match(/oobCode=([A-Za-z0-9_-]+)/i);
    if (m) return m[1];

    // 4) Pola umum: parameter oobCode di dalam teks
    m = text.match(/oobCode%3D([A-Za-z0-9_-]+)/i);
    if (m) return m[1];
  }

  return null;
}

/* ================================================================
   INTERNAL POST
   ================================================================ */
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
   WEBSOCKET BUILT-IN (Node 22+)
   ================================================================ */
function openMailWs(email, onMail, log) {
  if (typeof globalThis.WebSocket !== 'function') {
    log.push(makeLog('warn', 'WebSocket built-in tidak tersedia (butuh Node 22+)'));
    return null;
  }

  const url = `wss://generator.email/notificon/ws?email=${encodeURIComponent(email)}`;
  let ws;
  try { ws = new globalThis.WebSocket(url); }
  catch (err) { log.push(makeLog('warn', 'Gagal buka WebSocket: ' + (err && err.message))); return null; }

  ws.addEventListener('open', () => {
    log.push(makeLog('poll', 'WebSocket terhubung, menunggu email baru…'));
  });

  ws.addEventListener('message', (ev) => {
    try {
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
      const msg = JSON.parse(raw);
      if (msg && msg.type === 'mail' && msg.link) {
        const id = String(msg.link).split('/').pop();
        onMail(id, msg);
      }
    } catch (_) {}
  });

  ws.addEventListener('error', (err) => {
    log.push(makeLog('warn', 'WebSocket error: ' + (err && err.message || 'unknown')));
  });

  return ws;
}

/* ================================================================
   SOCKET.IO FALLBACK
   ================================================================ */
function openSocketIo(email, onMail, log) {
  if (typeof globalThis.WebSocket !== 'function') return null;

  const url = 'wss://generator.email/socket.io/?EIO=3&transport=websocket';
  let ws;
  try { ws = new globalThis.WebSocket(url); }
  catch (err) { log.push(makeLog('warn', 'Gagal buka Socket.IO: ' + (err && err.message))); return null; }

  ws.addEventListener('open', () => {
    log.push(makeLog('poll', 'Socket.IO terhubung, mengirim watch_for_my_email…'));
    try { ws.send(`42["watch_for_my_email","${email}"]`); } catch (_) {}
  });

  ws.addEventListener('message', (ev) => {
    try {
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
      if (raw.startsWith('42')) {
        const arr = JSON.parse(raw.slice(2));
        if (Array.isArray(arr) && arr[0] === 'mail' && arr[1]) {
          const msg = arr[1];
          const id = msg.link ? String(msg.link).split('/').pop() : msg.id;
          if (id) onMail(id, msg);
        }
      }
    } catch (_) {}
  });

  return ws;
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

  log.push(makeLog('init',
    `Memulai aktivasi otomatis · Node ${process.version} · WebSocket built-in`
  ));

  try {
    // 1) Buat alamat email
    log.push(makeLog('email', 'Membuat alamat inbox di generator.email…'));
    const inbox = await client.createInbox();
    const email = inbox.email;
    log.push(makeLog('email', `Inbox dibuat: ${email} (domain: ${inbox.domain})`));

    // 2) Siapkan handler email + buka WS & Socket.IO SEBELUM kirim
    const seenIds = new Set();
    let magicLink = null;

    const mailHandler = async (id, msg) => {
      if (seenIds.has(id)) return;
      seenIds.add(id);

      const subject = msg.subject || '';
      const sender  = msg.from || msg.sender || '';
      log.push(makeLog('mail', `Email masuk: "${subject}" dari ${sender}`));

      const analysis = analyzeEmail({ subject, sender });
      if (analysis.skip) {
        log.push(makeLog('extract', 'Email sistem/welcome diabaikan'));
        return;
      }

      try {
        const html = await client.getMessageHtml(email, id);
        const link = extractMagicLink(html);
        if (link) {
          magicLink = link;
          log.push(makeLog('extract', 'Magic link / oobCode ditemukan'));
        } else {
          log.push(makeLog('extract', 'Tidak ada oobCode di pesan ini (setelah QP decode)'));
        }
      } catch (err) {
        log.push(makeLog('warn', 'Gagal baca isi pesan: ' + (err && err.message)));
      }
    };

    const ws = openMailWs(email, mailHandler, log);
    const sio = openSocketIo(email, mailHandler, log);

    // 3) Kirim magic link
    log.push(makeLog('send', `Mengirim magic link ke ${email}…`));
    const sendResult = await internalPost(req, '/api/send-link', { email });
    if (!sendResult || !sendResult.success) {
      throw new Error('Gagal mengirim magic link: ' +
        (sendResult && sendResult.message ? sendResult.message : 'respons tidak valid'));
    }
    log.push(makeLog('send', 'Magic link terkirim'));

    // 4) Tunggu magicLink terisi
    const waitUntil = pollDeadline;
    while (!magicLink && Date.now() < waitUntil) {
      await new Promise(r => setTimeout(r, 300));
    }

    try { if (ws && ws.close) ws.close(); } catch (_) {}
    try { if (sio && sio.close) sio.close(); } catch (_) {}

    if (!magicLink) {
      throw new Error(
        'Tidak menemukan magic link dalam batas waktu. ' +
        'Email mungkin masuk tetapi oobCode tidak terbaca (format QP/base64 tidak terduga).'
      );
    }

    // 5) Verifikasi
    if (deadline - Date.now() < 1500) throw new Error('Sisa waktu tidak cukup untuk verifikasi');
    log.push(makeLog('verify', 'Memverifikasi magic link…'));
    const verifyResult = await internalPost(req, '/api/verify-link', { email, magicLink });
    if (!verifyResult || !verifyResult.success || !verifyResult.data) {
      throw new Error('Verifikasi gagal: ' +
        (verifyResult && verifyResult.message ? verifyResult.message : 'respons tidak valid'));
    }
    log.push(makeLog('verify', 'Verifikasi berhasil'));

    // 6) Sukses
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
