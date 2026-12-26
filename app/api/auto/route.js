/*
  app/api/auto/route.js — IRGXYMODS
  Auto activation generator.email (arsitektur 2026: inbox_ctx + WebSocket).
  ─────────────────────────────────────────────────────────────
  Tidak lagi memakai check_adres_validation3.php (sudah 404).
  Inbox dibuat dengan menetapkan cookie inbox_ctx = "domain/user/".
  Daftar domain dari /api/domains.php (X-API-Token).
  Pesan baru ditangkap via WebSocket + fallback polling HTML.
  ─────────────────────────────────────────────────────────────
*/

'use strict';

const express = require('express');
const axios   = require('axios');
const crypto  = require('crypto');

let WebSocket = null;
try { WebSocket = require('ws'); } catch (_) { WebSocket = null; }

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
   GENERATOR.EMAIL CLIENT (arsitektur terbaru)
   ================================================================ */
class GeneratorEmailClient {
  constructor() {
    this.jar = new CookieJar();
    this.domainsCache = null;
    this.domainsCachedAt = 0;
    this.apiToken = null;
    this.user = null;
    this.domain = null;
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

  /* ------------------------------------------------------------
     Ambil daftar domain dari /api/domains.php (X-API-Token)
     ------------------------------------------------------------ */
  async getDomains() {
    if (this.domainsCache && Date.now() - this.domainsCachedAt < 300000) {
      return this.domainsCache;
    }

    // Pertama, buka halaman utama untuk mendapatkan token
    try {
      await this._request(GEN_BASE + '/', { timeout: 15000 });
    } catch (_) {}

    let domains = [];
    try {
      const res = await this._request(GEN_BASE + '/api/domains.php', {
        headers: {
          'X-API-Token': this.apiToken || '',
          'Origin': GEN_BASE,
          'Referer': GEN_BASE + '/',
        },
        timeout: 15000,
      });

      if (res.status >= 200 && res.status < 300) {
        let data = res.data;
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch (_) {}
        }
        const list = Array.isArray(data)
          ? data
          : (data && Array.isArray(data.domains) ? data.domains : null);
        if (list) {
          domains = list
            .map(d => (typeof d === 'string' ? d : d && d.domain))
            .filter(Boolean);
        }
      }
    } catch (_) {}

    // Fallback domain yang masih aktif (termasuk dari UI dropdown)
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

  /* ------------------------------------------------------------
     Buat inbox: pilih domain + username, lalu SET cookie inbox_ctx
     (tidak ada endpoint POST validasi lagi)
     ------------------------------------------------------------ */
  async createInbox() {
    const domains = await this.getDomains();
    if (!domains.length) throw new Error('Tidak ada domain aktif dari generator.email');

    const domain = domains[Math.floor(Math.random() * domains.length)];
    const username = 'u' + crypto.randomBytes(5).toString('hex');

    this.user = username;
    this.domain = domain;

    // Set inbox_ctx = "domain/user/" → ini yang "membuat" inbox
    this.jar.set('inbox_ctx', encodeURIComponent(`${domain}/${username}/`));
    this.jar.set('inbox_n', '8');

    // Buka halaman untuk memastikan sesi & cookie valid (bukan POST)
    const res = await this._request(GEN_BASE + '/', { timeout: 15000 });
    if (res.status >= 400 && res.status !== 503) {
      throw new Error(`generator.email HTTP ${res.status} saat inisialisasi inbox`);
    }

    return { email: `${username}@${domain}`, username, domain };
  }

  /* ------------------------------------------------------------
     Baca HTML inbox (dengan inbox_ctx yang sudah di-set)
     ------------------------------------------------------------ */
  async fetchInboxHtml(email, msgId = null) {
    const [user, domain] = String(email).split('@');
    const ctx = msgId ? `${domain}/${user}/${msgId}` : `${domain}/${user}/`;
    this.jar.set('inbox_ctx', encodeURIComponent(ctx));
    this.jar.set('inbox_n', '8');

    const res = await this._request(GEN_BASE + '/', { timeout: 15000 });
    if (res.status === 503) throw new Error('Anti-bot 503 saat baca inbox');
    if (res.status >= 400) throw new Error(`generator.email HTTP ${res.status} saat baca inbox`);
    return String(res.data || '');
  }

  /* ------------------------------------------------------------
     Parse daftar pesan dari HTML
     ------------------------------------------------------------ */
  parseMessagesFromHtml(html) {
    const messages = [];
    const rowRe = /onclick="loadInboxClientSide\('([^']+)'\)"[^>]*>([\s\S]*?)<\/tr>/gi;
    let m;
    while ((m = rowRe.exec(html)) !== null) {
      const link = m[1].trim();
      const rowHtml = m[2];
      const id = link.split('/').pop();
      const getText = cls => {
        const mm = rowHtml.match(new RegExp(`class="[^"]*\\b${cls}\\b[^"]*">([\\s\\S]*?)<`, 'i'));
        return mm ? mm[1].replace(/<[^>]+>/g, '').trim() : '';
      };
      messages.push({
        id, link,
        sender:  getText('from_div_45g45gg'),
        subject: getText('subj_div_45g45gg'),
        date:    getText('time_div_45g45gg'),
      });
    }
    return messages;
  }

  /* ------------------------------------------------------------
     Ambil isi HTML satu pesan
     ------------------------------------------------------------ */
  async getMessageHtml(email, msgId) {
    return this.fetchInboxHtml(email, msgId);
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
   WEBSOCKET WAIT (opsional jika 'ws' terpasang)
   ================================================================ */
function waitForMailWs(email, client, deadline, seenIds) {
  if (!WebSocket) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => { if (!settled) { settled = true; resolve(val); } };

    let ws;
    try {
      ws = new WebSocket(
        `wss://generator.email/notificon/ws?email=${encodeURIComponent(email)}`,
        { headers: { 'User-Agent': USER_AGENT, 'Origin': 'https://generator.email' } }
      );
    } catch (_) { return finish(null); }

    const timer = setTimeout(() => {
      try { ws.terminate(); } catch (_) {}
      finish(null);
    }, Math.max(0, deadline - Date.now()));

    ws.on('message', async (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg && msg.type === 'mail' && msg.link) {
          const id = String(msg.link).split('/').pop();
          if (!seenIds.has(id)) {
            seenIds.add(id);
            try {
              const html = await client.getMessageHtml(email, id);
              const link = extractMagicLink(html);
              if (link) {
                clearTimeout(timer);
                try { ws.terminate(); } catch (_) {}
                finish(link);
              }
            } catch (_) {}
          }
        }
      } catch (_) {}
    });
    ws.on('error', () => { clearTimeout(timer); finish(null); });
    ws.on('close', () => { clearTimeout(timer); finish(null); });
  });
}

/* ================================================================
   HTTP POLLING (fallback tanpa ws)
   ================================================================ */
async function waitForMailHttp(email, client, deadline, pollInterval, seenIds, log) {
  while (Date.now() < deadline) {
    let messages = [];
    try {
      const html = await client.fetchInboxHtml(email);
      messages = client.parseMessagesFromHtml(html);
    } catch (err) {
      log.push(makeLog('warn', 'Gagal membaca inbox (HTTP): ' + err.message));
    }

    const candidates = messages
      .filter(m => !seenIds.has(m.id))
      .map(m => ({ ...m, analysis: analyzeEmail(m) }))
      .filter(m => !m.analysis.skip)
      .sort((a, b) => b.analysis.score - a.analysis.score);

    for (const msg of candidates) {
      seenIds.add(msg.id);
      log.push(makeLog('mail', `Email baru: "${msg.subject}" dari ${msg.sender}`));
      try {
        const html = await client.getMessageHtml(email, msg.id);
        const link = extractMagicLink(html);
        if (link) { log.push(makeLog('extract', 'Magic link ditemukan')); return link; }
        log.push(makeLog('extract', 'Tidak ada oobCode di pesan ini, lanjut…'));
      } catch (err) {
        log.push(makeLog('warn', 'Gagal baca isi pesan: ' + err.message));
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

  log.push(makeLog('init', `Memulai aktivasi otomatis (WS: ${WebSocket ? 'aktif' : 'fallback HTTP polling'})`));

  try {
    // 1) Buat alamat email (tanpa endpoint POST)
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

    // 3) Cari magic link
    log.push(makeLog('poll', 'Menunggu email masuk di inbox…'));
    const seenIds = new Set();
    let magicLink = null;

    // 3a) Cek HTML awal
    try {
      const htmlInit = await client.fetchInboxHtml(email);
      const initMessages = client.parseMessagesFromHtml(htmlInit);
      const initCandidates = initMessages
        .map(m => ({ ...m, analysis: analyzeEmail(m) }))
        .filter(m => !m.analysis.skip)
        .sort((a, b) => b.analysis.score - a.analysis.score);
      for (const msg of initCandidates) {
        seenIds.add(msg.id);
        log.push(makeLog('mail', `Email awal: "${msg.subject}" dari ${msg.sender}`));
        const html = await client.getMessageHtml(email, msg.id);
        const link = extractMagicLink(html);
        if (link) { magicLink = link; log.push(makeLog('extract', 'Magic link ditemukan di inbox awal')); break; }
      }
    } catch (err) {
      log.push(makeLog('warn', 'Cek inbox awal gagal: ' + err.message));
    }

    // 3b) WebSocket real-time
    if (!magicLink && WebSocket) {
      log.push(makeLog('poll', 'Menunggu email baru (WebSocket)…'));
      magicLink = await waitForMailWs(email, client, pollDeadline, seenIds);
    }

    // 3c) Fallback HTTP polling
    if (!magicLink) {
      log.push(makeLog('poll', 'Fallback HTTP polling…'));
      const remaining = Math.max(0, pollDeadline - Date.now());
      if (remaining > 1000) {
        magicLink = await waitForMailHttp(email, client, pollDeadline, AUTO_POLL_INTERVAL_MS, seenIds, log);
      }
    }

    if (!magicLink) throw new Error('Tidak menemukan magic link dalam batas waktu.');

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
