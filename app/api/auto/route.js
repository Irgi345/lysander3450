/*
  app/api/auto/route.js — IRGXYMODS
  Auto activation menggunakan generator.email (satu-satunya provider email).
  Tidak ada lagi mail.tm / mail.gw / 1secmail / guerrilla.
  ─────────────────────────────────────────────────────────────
  Kontrak API:
    POST /api/auto  body {}  →  { success, message, data{...}, log[], durationMs }
  ─────────────────────────────────────────────────────────────
*/

'use strict';

const express = require('express');
const axios   = require('axios');
const crypto  = require('crypto');

const router = express.Router();

/* ================================================================
   ENV BUDGET (detik/milidetik)
   ================================================================ */
const AUTO_TOTAL_BUDGET_MS   = Number(process.env.AUTO_TOTAL_BUDGET_MS)   || 45000;
const AUTO_POLL_MAX_MS       = Number(process.env.AUTO_POLL_MAX_MS)       || 30000;
const AUTO_POLL_INTERVAL_MS  = Number(process.env.AUTO_POLL_INTERVAL_MS)  || 2500;
const AUTO_RESERVE_AUTH_MS   = Number(process.env.AUTO_RESERVE_AUTH_MS)   || 6000;

/* ================================================================
   GENERATOR.EMAIL CLIENT
   ─────────────────────────────────────────────────────────────
   • Cookie jar manual (axios tidak menyimpan cookie di Node)
   • Endpoint:
       - POST /check_adres_validation3.php   (buat email)
       - GET  /                              (baca inbox via cookie inbox_ctx)
       - GET  /api/domains.php               (daftar domain, butuh X-API-Token)
   ================================================================ */
const GEN_BASE = 'https://generator.email';

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// Domain fallback yang diketahui aktif (dipakai jika fetch domains gagal)
const FALLBACK_DOMAINS = [
  'sentra-premium.com',
  'starcheck.in',
  'xxvd.net',
  'yellofdf2.click',
  'tidylifehub.com',
  'eewmaop.com',
  'buyreview.us',
  'mailvip.net',
  'cuscuscuspen.life',
  'angiiidayyy.click',
  'gmail-xsniper.space',
  'binancepools.cloud',
  'makeraura.online',
  'owo-mailteam.cyou',
  'edankeunwe.site',
  'leviacerman.store',
  'hilmipremindo.com',
  'capcut.space',
  'boxmail1.com',
  'kawneha.site',
  'banri.xyz',
];

class CookieJar {
  constructor() { this.map = new Map(); }

  set(name, value) {
    if (!name || value == null) return;
    this.map.set(String(name).trim(), String(value));
  }

  header() {
    return [...this.map.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  absorb(setCookieHeader) {
    if (!setCookieHeader) return;
    const list = Array.isArray(setCookieHeader)
      ? setCookieHeader
      : [setCookieHeader];

    for (const raw of list) {
      const first = String(raw).split(';', 1)[0];
      const idx = first.indexOf('=');
      if (idx <= 0) continue;
      const name  = first.slice(0, idx).trim();
      const value = first.slice(idx + 1).trim();
      this.set(name, value);
    }
  }
}

class GeneratorEmailClient {
  constructor() {
    this.jar = new CookieJar();
    this.domainsCache = null;
    this.domainsCachedAt = 0;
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
      url,
      method,
      headers,
      data: opts.data,
      timeout: opts.timeout || 15000,
      maxRedirects: 0,
      validateStatus: () => true,
      responseType: 'text',
      transformResponse: [d => d], // jangan parse JSON otomatis
    });

    this.jar.absorb(res.headers['set-cookie']);

    // Ikuti redirect manual
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.location;
      if (loc) {
        const next = new URL(loc, url).toString();
        const nextMethod = (res.status === 303 || (res.status === 301 || res.status === 302) && method === 'POST')
          ? 'GET'
          : method;
        return this._request(next, {
          ...opts,
          method: nextMethod,
          data: nextMethod === 'GET' ? undefined : opts.data,
          _hop: (opts._hop || 0) + 1,
        });
      }
    }

    return res;
  }

  /* ============================================================
     DAFTAR DOMAIN
     ============================================================ */
  async getDomains() {
    const now = Date.now();
    if (this.domainsCache && now - this.domainsCachedAt < 5 * 60 * 1000) {
      return this.domainsCache;
    }

    try {
      // Ambil halaman untuk token X-API-Token
      const page = await this._request(GEN_BASE + '/', { timeout: 15000 });
      const html = String(page.data || '');
      const tokenMatch =
        html.match(/X-API-Token['"]?\s*[:=]\s*['"]([^'"]+)['"]/i) ||
        html.match(/api[_-]?token['"]?\s*[:=]\s*['"]([^'"]+)['"]/i);

      const headers = {};
      if (tokenMatch) headers['X-API-Token'] = tokenMatch[1];

      const res = await this._request(GEN_BASE + '/api/domains.php', {
        headers,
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

        if (list && list.length) {
          const domains = list
            .map(d => (typeof d === 'string' ? d : d && d.domain))
            .filter(Boolean);
          if (domains.length) {
            this.domainsCache = domains;
            this.domainsCachedAt = now;
            return domains;
          }
        }
      }
    } catch (_) {
      // lanjut ke fallback
    }

    this.domainsCache = FALLBACK_DOMAINS.slice();
    this.domainsCachedAt = now;
    return this.domainsCache;
  }

  /* ============================================================
     BUAT INBOX BARU
     ============================================================ */
  async createInbox() {
    const domains = await this.getDomains();
    const domain  = domains[Math.floor(Math.random() * domains.length)];
    const username = 'u' + crypto.randomBytes(5).toString('hex');

    const res = await this._request(
      GEN_BASE + '/check_adres_validation3.php',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          'Origin': GEN_BASE,
          'Referer': GEN_BASE + '/',
        },
        data: new URLSearchParams({ usr: username, dmn: domain }).toString(),
        timeout: 15000,
      }
    );

    let json = res.data;
    if (typeof json === 'string') {
      try { json = JSON.parse(json); } catch (_) {}
    }

    if (!json || json.status !== 'good') {
      throw new Error(
        `generator.email menolak alamat ${username}@${domain}: ` +
        (json && json.message ? json.message : 'status tidak diketahui')
      );
    }

    return {
      email: `${username}@${domain}`,
      username,
      domain,
      uptime: json.uptime || null,
    };
  }

  /* ============================================================
     BACA INBOX
     ============================================================ */
  _setInboxCtx(ctx) {
    this.jar.set('inbox_ctx', encodeURIComponent(ctx));
  }

  async _getInboxPage(ctx) {
    this._setInboxCtx(ctx);
    const res = await this._request(GEN_BASE + '/', { timeout: 15000 });
    if (res.status >= 400) {
      throw new Error(`generator.email HTTP ${res.status} saat baca inbox`);
    }
    return String(res.data || '');
  }

  /**
   * Kembalikan daftar pesan (id + link) dari halaman inbox.
   */
  async listMessages(email) {
    const [user, domain] = String(email).split('@');
    if (!user || !domain) throw new Error('Email tidak valid: ' + email);

    const html = await this._getInboxPage(`${domain}/${user}/`);
    const messages = [];
    const rowRe = /onclick="loadInboxClientSide\('([^']+)'\)"\s+class="([^"]*)"/g;
    let m;
    while ((m = rowRe.exec(html)) !== null) {
      const link = m[1].trim().replace(/^\/+|\/+$/g, '');
      const id   = link.split('/').pop();
      const segment = html.slice(rowRe.lastIndex, rowRe.lastIndex + 2500);

      const field = cls => {
        const mm = segment.match(
          new RegExp(`class="[^"]*\\b${cls}\\b[^"]*">([\\s\\S]*?)<`, 'i')
        );
        return mm ? mm[1].replace(/<[^>]+>/g, '').trim() : '';
      };

      messages.push({
        id,
        link,
        sender:  field('from_div_45g45gg'),
        subject: field('subj_div_45g45gg'),
        date:    field('time_div_45g45gg'),
      });
    }
    return messages;
  }

  /**
   * Baca isi satu pesan (HTML mentah).
   */
  async getMessageHtml(email, msgId) {
    const [user, domain] = String(email).split('@');
    return this._getInboxPage(`${domain}/${user}/${msgId}`);
  }
}

/* ================================================================
   UTILITAS
   ================================================================ */
function nowIso() { return new Date().toISOString(); }

function makeLog(step, message) {
  return { step, message, at: nowIso() };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Analisis pesan: hard-skip welcome/system email, skor prioritas Firebase/Alight.
 */
function analyzeEmail(msg) {
  const subject = String(msg.subject || '').toLowerCase();
  const sender  = String(msg.sender || '').toLowerCase();

  // Hard-skip email sistem/welcome
  const skipPatterns = [
    /welcome to /,
    /thank you for (using|joining)/,
    /confirm your (account|email)/,
    /verify your (email|account)/,
    /account confirmation/,
    /newsletter/,
    /your account has been created/,
    /getting started/,
  ];
  if (skipPatterns.some(re => re.test(subject) || re.test(sender))) {
    return { skip: true, score: 0, reason: 'system/welcome email' };
  }

  let score = 0;
  if (/firebase/.test(subject) || /firebase/.test(sender)) score += 10;
  if (/alight/.test(subject) || /alight/.test(sender)) score += 10;
  if (/magic link|sign.?in|verification|verify|confirmation|oobcode/.test(subject)) score += 5;
  if (/no-?reply|noreply/.test(sender)) score += 2;

  return { skip: false, score, reason: 'ok' };
}

/**
 * Ekstraksi oobCode / magic link multi-pass:
 *   1) direct URL with oobCode
 *   2) JSON field "oobCode"
 *   3) HTML-entity decoded oobCode
 *   4) base64 MIME (jika ada)
 */
function extractMagicLink(html) {
  if (!html) return null;

  const decoded = String(html)
    .replace(/&amp;/g, '&')
    .replace(/&#x2F;/gi, '/')
    .replace(/&#47;/g, '/')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/=3D/gi, '=')
    .replace(/=\r?\n/g, ''); // soft break QP

  // 1) URL dengan oobCode
  let m = decoded.match(/https?:\/\/[^\s"'<>]*oobCode[^\s"'<>]*/i);
  if (m) return m[0];

  // 2) JSON field oobCode
  m = decoded.match(/"oobCode"\s*:\s*"([^"]+)"/i);
  if (m) return m[1];

  // 3) oobCode=...
  m = decoded.match(/oobCode=([A-Za-z0-9_-]+)/i);
  if (m) return m[1];

  return null;
}

/* ================================================================
   INTERNAL FETCH ke /api/send-link dan /api/verify-link
   ================================================================ */
function buildInternalUrl(req, pathname) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .toString()
    .split(',')[0]
    .trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}${pathname}`;
}

async function internalPost(req, pathname, body) {
  const url = buildInternalUrl(req, pathname);
  const res = await axios.post(url, body, {
    headers: { 'content-type': 'application/json' },
    timeout: 20000,
    validateStatus: () => true,
  });
  return res.data;
}

/* ================================================================
   HANDLER POST /api/auto
   ================================================================ */
router.post('/', async (req, res) => {
  const startedAt = Date.now();
  const log = [];
  const client = new GeneratorEmailClient();

  const totalBudget = AUTO_TOTAL_BUDGET_MS;
  const pollMax     = Math.min(AUTO_POLL_MAX_MS, totalBudget - AUTO_RESERVE_AUTH_MS);
  const pollInterval = AUTO_POLL_INTERVAL_MS;
  const deadline    = startedAt + totalBudget;

  log.push(makeLog('init', 'Memulai aktivasi otomatis dengan generator.email'));

  try {
    /* ------------------------------------------------------------
       1) Buat alamat email di generator.email
       ------------------------------------------------------------ */
    log.push(makeLog('email', 'Membuat alamat inbox di generator.email…'));
    const inbox = await client.createInbox();
    const email = inbox.email;

    log.push(makeLog('email', `Inbox dibuat: ${email} (domain: ${inbox.domain})`));

    /* ------------------------------------------------------------
       2) Kirim magic link via /api/send-link
       ------------------------------------------------------------ */
    log.push(makeLog('send', `Mengirim magic link ke ${email}…`));
    const sendResult = await internalPost(req, '/api/send-link', { email });

    if (!sendResult || !sendResult.success) {
      throw new Error(
        'Gagal mengirim magic link: ' +
        (sendResult && sendResult.message ? sendResult.message : 'respons tidak valid')
      );
    }
    log.push(makeLog('send', 'Magic link terkirim'));

    /* ------------------------------------------------------------
       3) Polling inbox generator.email
       ------------------------------------------------------------ */
    log.push(makeLog('poll', 'Menunggu email masuk di inbox…'));

    let magicLink = null;
    let lastError = null;
    const seenIds = new Set();
    const pollDeadline = Math.min(deadline, startedAt + pollMax);

    while (Date.now() < pollDeadline && !magicLink) {
      let messages = [];
      try {
        messages = await client.listMessages(email);
      } catch (err) {
        lastError = err;
        log.push(makeLog('warn', 'Gagal membaca inbox: ' + err.message));
      }

      // Urutkan: skor tertinggi dulu
      const candidates = messages
        .filter(msg => !seenIds.has(msg.id))
        .map(msg => ({ ...msg, analysis: analyzeEmail(msg) }))
        .filter(msg => !msg.analysis.skip)
        .sort((a, b) => b.analysis.score - a.analysis.score);

      for (const msg of candidates) {
        seenIds.add(msg.id);
        log.push(makeLog('mail', `Email baru: "${msg.subject}" dari ${msg.sender}`));

        try {
          const html = await client.getMessageHtml(email, msg.id);
          const link = extractMagicLink(html);

          if (link) {
            magicLink = link;
            log.push(makeLog('extract', 'Magic link / oobCode ditemukan'));
            break;
          } else {
            log.push(makeLog('extract', 'Tidak ada oobCode di pesan ini, lanjut…'));
          }
        } catch (err) {
          lastError = err;
          log.push(makeLog('warn', 'Gagal membaca isi pesan: ' + err.message));
        }
      }

      if (magicLink) break;

      const remaining = pollDeadline - Date.now();
      if (remaining <= 0) break;

      await new Promise(r => setTimeout(r, Math.min(pollInterval, remaining)));
    }

    if (!magicLink) {
      throw new Error(
        'Tidak menemukan magic link dalam batas waktu. ' +
        (lastError ? `Error terakhir: ${lastError.message}` : '')
      );
    }

    /* ------------------------------------------------------------
       4) Verifikasi via /api/verify-link
       ------------------------------------------------------------ */
    const remainingForAuth = deadline - Date.now();
    if (remainingForAuth < 1500) {
      throw new Error('Sisa waktu tidak cukup untuk verifikasi');
    }

    log.push(makeLog('verify', 'Memverifikasi magic link…'));
    const verifyResult = await internalPost(req, '/api/verify-link', {
      email,
      magicLink,
    });

    if (!verifyResult || !verifyResult.success || !verifyResult.data) {
      throw new Error(
        'Verifikasi gagal: ' +
        (verifyResult && verifyResult.message ? verifyResult.message : 'respons tidak valid')
      );
    }

    log.push(makeLog('verify', 'Verifikasi berhasil'));

    /* ------------------------------------------------------------
       5) Respons sukses
       ------------------------------------------------------------ */
    const data = {
      ...verifyResult.data,
      // pastikan field email final dari inbox yang dibuat
      email,
      provider: 'generator.email',
      inboxUrl: `https://generator.email/${inbox.domain}/${inbox.username}`,
    };

    const durationMs = Date.now() - startedAt;
    log.push(makeLog('done', `Aktivasi selesai dalam ${durationMs}ms`));

    return res.status(200).json({
      success: true,
      message: 'Aktivasi premium berhasil',
      data,
      log,
      durationMs,
    });
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    log.push(makeLog('error', err.message || 'Terjadi kesalahan'));
    return res.status(200).json({
      success: false,
      message: err.message || 'Aktivasi otomatis gagal',
      data: null,
      log,
      durationMs,
    });
  }
});

module.exports = router;
