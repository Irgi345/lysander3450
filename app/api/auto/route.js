/*
  app/api/auto/route.js — IRGXYMODS
  Auto activation generator.email (arsitektur 2026: WebSocket + Socket.IO).
  ─────────────────────────────────────────────────────────────
  Perbaikan:
    • WebSocket built-in (Node 22+) + fallback Socket.IO (jika WS tidak
      mengirim event).
    • Menangani race condition: buka koneksi WS/Socket.IO SEBELUM mengirim
      email, sehingga notifikasi tidak terlewat.
    • Log detail setiap tahap untuk diagnosa.
    • Tidak ada dependency tambahan (Socket.IO client diimplementasikan
      manual via WebSocket upgrade).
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

  /* Ambil isi pesan via URL inbox individual (masih berfungsi untuk baca) */
  async getMessageHtml(email, msgId) {
    const [user, domain] = String(email).split('@');
    const ctx = msgId ? `${domain}/${user}/${msgId}` : `${domain}/${user}/`;
    this.jar.set('inbox_ctx', encodeURIComponent(ctx));

    const res = await this._request(GEN_BASE + '/', { timeout: 15000 });
    if (res.status >= 400) throw new Error(`generator.email HTTP ${res.status} saat baca pesan`);
    return String(res.data || '');
  }

  /* Fallback HTTP via /inbox3/ (jika masih ada) */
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
   WEBSOCKET BUILT-IN (Node 22+)
   ================================================================ */
function openMailWs(email, onMail, log) {
  if (typeof globalThis.WebSocket !== 'function') {
    log.push(makeLog('warn', 'WebSocket built-in tidak tersedia (butuh Node 22+)'));
    return null;
  }

  const url = `wss://generator.email/notificon/ws?email=${encodeURIComponent(email)}`;
  let ws;
  try {
    ws = new globalThis.WebSocket(url);
  } catch (err) {
    log.push(makeLog('warn', 'Gagal buka WebSocket: ' + (err && err.message)));
    return null;
  }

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
    } catch (_) { /* bukan JSON */ }
  });

  ws.addEventListener('error', (err) => {
    log.push(makeLog('warn', 'WebSocket error: ' + (err && err.message || 'unknown')));
  });

  ws.addEventListener('close', () => {
    log.push(makeLog('warn', 'WebSocket tertutup'));
  });

  return ws;
}

/* ================================================================
   SOCKET.IO FALLBACK (implementasi manual)
   generator.email juga mendengarkan socket.io di path /socket.io
   dengan event 'watch_for_my_email'.
   ================================================================ */
function openSocketIo(email, onMail, log) {
  if (typeof globalThis.WebSocket !== 'function') return null;

  // Socket.io v2/v3 handshake: wss://generator.email/socket.io/?EIO=3&transport=websocket
  const url = 'wss://generator.email/socket.io/?EIO=3&transport=websocket';
  let ws;
  try {
    ws = new globalThis.WebSocket(url);
  } catch (err) {
    log.push(makeLog('warn', 'Gagal buka Socket.IO: ' + (err && err.message)));
    return null;
  }

  let opened = false;

  ws.addEventListener('open', () => {
    opened = true;
    log.push(makeLog('poll', 'Socket.IO terhubung, mengirim watch_for_my_email…'));
    // Event socket.io: 42["watch_for_my_email","email@domain"]
    try {
      const payload = `42["watch_for_my_email","${email}"]`;
      ws.send(payload);
    } catch (_) {}
  });

  ws.addEventListener('message', (ev) => {
    try {
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
      // Socket.io frame: 42[...]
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

  ws.addEventListener('error', () => {
    if (!opened) log.push(makeLog('warn', 'Socket.IO gagal terhubung'));
  });

  return ws;
}

/* ================================================================
   POLLING FALLBACK /inbox3/ (jika WebSocket & Socket.IO gagal)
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

  log.push(makeLog('init',
    `Memulai aktivasi otomatis · Node ${process.version} · WebSocket: built-in`
  ));

  try {
    // 1) Buat alamat email
    log.push(makeLog('email', 'Membuat alamat inbox di generator.email…'));
    const inbox = await client.createInbox();
    const email = inbox.email;
    log.push(makeLog('email', `Inbox dibuat: ${email} (domain: ${inbox.domain})`));

    // 2) Buka WebSocket SEBELUM mengirim email (hindari race condition)
    const seenIds = new Set();
    let magicLink = null;

    const mailHandler = async (id, msg) => {
      if (seenIds.has(id)) return;
      seenIds.add(id);
      const analysis = analyzeEmail({ subject: msg.subject, sender: msg.from || msg.sender });
      if (analysis.skip) {
        log.push(makeLog('extract', 'Email sistem/welcome diabaikan'));
        return;
      }
      log.push(makeLog('mail', `Email masuk: "${msg.subject || ''}" dari ${msg.from || msg.sender || ''}`));
      try {
        const html = await client.getMessageHtml(email, id);
        const link = extractMagicLink(html);
        if (link) {
          magicLink = link;
          log.push(makeLog('extract', 'Magic link ditemukan'));
        } else {
          log.push(makeLog('extract', 'Tidak ada oobCode di pesan ini'));
        }
      } catch (err) {
        log.push(makeLog('warn', 'Gagal baca pesan: ' + (err && err.message)));
      }
    };

    // Buka WebSocket utama
    const ws = openMailWs(email, mailHandler, log);

    // Buka Socket.IO sebagai backup (jika WS utama tidak mengirim)
    const sio = openSocketIo(email, mailHandler, log);

    // 3) Kirim magic link
    log.push(makeLog('send', `Mengirim magic link ke ${email}…`));
    const sendResult = await internalPost(req, '/api/send-link', { email });
    if (!sendResult || !sendResult.success) {
      throw new Error('Gagal mengirim magic link: ' + (sendResult && sendResult.message ? sendResult.message : 'respons tidak valid'));
    }
    log.push(makeLog('send', 'Magic link terkirim'));

    // 4) Tunggu magicLink terisi (dari WS/Socket.IO)
    const waitUntil = pollDeadline;
    while (!magicLink && Date.now() < waitUntil) {
      await new Promise(r => setTimeout(r, 300));
    }

    // Tutup koneksi real-time
    try { if (ws && ws.close) ws.close(); } catch (_) {}
    try { if (sio && sio.close) sio.close(); } catch (_) {}

    // 5) Jika WS & Socket.IO gagal, coba fallback /inbox3/
    if (!magicLink) {
      log.push(makeLog('poll', 'WebSocket/Socket.IO tidak menghasilkan email, fallback /inbox3/…'));
      const remaining = Math.max(0, pollDeadline - Date.now());
      if (remaining > 2000) {
        magicLink = await waitForMailInbox3(email, client, pollDeadline, AUTO_POLL_INTERVAL_MS, seenIds, log);
      }
    }

    if (!magicLink) {
      throw new Error(
        'Tidak menemukan magic link dalam batas waktu. ' +
        'Kemungkinan email tidak terkirim ke generator.email (rate-limit/firewall) ' +
        'atau WebSocket/Socket.IO tidak mengirim event untuk pesan ini.'
      );
    }

    // 6) Verifikasi
    if (deadline - Date.now() < 1500) throw new Error('Sisa waktu tidak cukup untuk verifikasi');
    log.push(makeLog('verify', 'Memverifikasi magic link…'));
    const verifyResult = await internalPost(req, '/api/verify-link', { email, magicLink });
    if (!verifyResult || !verifyResult.success || !verifyResult.data) {
      throw new Error('Verifikasi gagal: ' + (verifyResult && verifyResult.message ? verifyResult.message : 'respons tidak valid'));
    }
    log.push(makeLog('verify', 'Verifikasi berhasil'));

    // 7) Sukses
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
