/* ================================================================
   IRGXYMODS — SPOTIFY CLONE (spotify.js v5.4)
   Path   : js/spotify.js
   Match  : html/spotify.html v4.1.1 + css/spotify.css v4.3
            + app/api/youtube/route.js v6.2 + server.js v2.1

   CHANGELOG v5.4 (dari v5.3) — FIX "PLAY >1 MENIT":
     🔥 FIX #1: resolveAudioForTrack PAKAI PROXY /audio?id=VIDEO_ID
                (bukan data.audioUrl direct googlevideo).
                Direct URL kena throttle ~60s + tidak ada Range 206.
     🔥 FIX #2: Validasi videoId 11+ char sebelum build URL.
     🔥 FIX #3: playTrack → audio.load() explicit force Range 206.
     🔥 FIX #4: Error handler 3-tier retry + /diag verdict check.
                Deteksi verdict=throttled → warning + preview fallback.
     🔥 FIX #5: Debug log loadedmetadata + timeupdate tiap 30s.
     🔥 FIX #6: Buffer indicator via 'progress' event (bukan hanya
                timeupdate).
     🔥 FIX #7: 'stalled' + 'waiting' event → toast warning.
     🔥 FIX #8: audio.crossOrigin = null + audio.playsInline = true.
     🔥 FIX #9: Battery-safe probe 45s — deteksi stuck <5s → warning.
     🔥 FIX #10: Complete init() + bootstrap (readyState aware).

   Fitur tetap v5.3:
     • ensureAudio() DOM #spAudio, 15+ fullscreen buttons,
       popover toggle, keyboard nav, sleep timer, share, etc.
     • 9 view SPA, player full song, iTunes metadata, lyrics,
       context menu, custom playlist, Media Session, persistence.
   ================================================================ */
(function () {
  'use strict';

  if (window.__SPOTIFY_MODULE_LOADED__) {
    console.warn('[Spotify] Modul sudah dimuat sebelumnya');
    return;
  }
  window.__SPOTIFY_MODULE_LOADED__ = true;

  /* ═══════════════════════════════════════════════
     CONFIG
     ═══════════════════════════════════════════════ */
  const API_OVERRIDE_RAW = (typeof window !== 'undefined' && window.IRGXY_BACKEND_URL)
    ? String(window.IRGXY_BACKEND_URL).replace(/\/+$/, '')
    : 'YOUR_BACKEND_URL_HERE';
  const API_OVERRIDE = API_OVERRIDE_RAW === 'YOUR_BACKEND_URL_HERE' ? '' : API_OVERRIDE_RAW;

  const CONFIG = {
    apiBase: API_OVERRIDE || window.location.origin,
    itunes: 'https://itunes.apple.com',
    lrclib: 'https://lrclib.net',
    country: 'ID',
    searchLimit: 25,
    fallbackDurationMs: 180000
  };

  /* ═══════════════════════════════════════════════
     HELPERS
     ═══════════════════════════════════════════════ */
  const $  = (s, c = document) => c.querySelector(s);
  const $$ = (s, c = document) => Array.from(c.querySelectorAll(s));

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const safeUrl = (u) => (u && /^https?:\/\//i.test(u)) ? u : '';

  const formatTime = (ms) => {
    if (!ms || ms < 0 || !isFinite(ms)) return '0:00';
    const total = Math.floor(ms / 1000);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  function attachImgFallback(img, icon = 'fa-music') {
    if (!img) return;
    img.addEventListener('error', function () {
      if (this.dataset.fallbackApplied) return;
      this.dataset.fallbackApplied = '1';
      const parent = this.parentElement;
      if (parent) {
        parent.innerHTML =
          `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#666;background:rgba(255,255,255,0.05);border-radius:inherit"><i class="fas ${icon}"></i></div>`;
      }
    }, { once: true });
  }

  const toast = (msg, type = 'success') => {
    const container = $('#toastContainer');
    const tmpl = $('#toastTemplate');
    if (container && tmpl) {
      const node = tmpl.content.cloneNode(true);
      const el = node.querySelector('.sp-toast');
      const msgEl = node.querySelector('.sp-toast-msg');
      const iconEl = node.querySelector('i');
      if (msgEl) msgEl.textContent = msg;
      if (iconEl && el) {
        const icons = {
          success: 'fa-check-circle',
          error: 'fa-times-circle',
          warning: 'fa-exclamation-triangle',
          info: 'fa-info-circle'
        };
        iconEl.className = 'fas ' + (icons[type] || 'fa-check-circle');
        const colors = {
          success: 'var(--sp-green)',
          error: '#f87171',
          warning: '#fbbf24',
          info: '#60a5fa'
        };
        el.style.borderLeftColor = colors[type] || colors.success;
      }
      container.appendChild(node);
      const toastEl = container.lastElementChild;
      if (toastEl) {
        setTimeout(() => {
          toastEl.style.transition = 'opacity 0.3s';
          toastEl.style.opacity = '0';
          setTimeout(() => { try { toastEl.remove(); } catch {} }, 320);
        }, 3000);
      }
    } else if (typeof window.showToast === 'function') {
      try { window.showToast(msg, type); } catch {}
    } else {
      console.log(`[toast:${type}]`, msg);
    }
  };

  const debounce = (fn, wait = 300) => {
    let t;
    return function (...args) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), wait);
    };
  };

  const greeting = () => {
    const h = new Date().getHours();
    if (h < 12) return 'Selamat pagi';
    if (h < 15) return 'Selamat siang';
    if (h < 18) return 'Selamat sore';
    return 'Selamat malam';
  };

  const cloneTemplate = (id) => {
    const tmpl = document.getElementById(id);
    if (!tmpl) return null;
    return tmpl.content.cloneNode(true).firstElementChild;
  };

  const copyToClipboard = async (text) => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return true; } catch {}
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch { return false; }
  };

  /* ═══════════════════════════════════════════════
     STORAGE
     ═══════════════════════════════════════════════ */
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} }
  };

  const KEYS = {
    volume: 'sp_volume',
    muted: 'sp_muted',
    likedIds: 'sp_liked_ids',
    likedTracks: 'sp_liked_tracks',
    recentTracks: 'sp_recent_tracks',
    recentAlbums: 'sp_recent_albums',
    recentArtists: 'sp_recent_artists',
    customPlaylists: 'sp_custom_playlists',
    searchHistory: 'sp_search_history',
    settings: 'sp_settings',
    profile: 'sp_profile',
    listenTime: 'sp_listen_time'
  };

  /* ═══════════════════════════════════════════════
     PRESET PLAYLISTS
     ═══════════════════════════════════════════════ */
  const PRESET_PLAYLISTS = [
    { id: 'preset-top-hits',   name: 'Top Hits',       query: 'top hits 2024',       icon: 'fa-fire',   custom: false },
    { id: 'preset-chill',      name: 'Chill Vibes',    query: 'chill acoustic',      icon: 'fa-moon',   custom: false },
    { id: 'preset-workout',    name: 'Workout',        query: 'workout dance',       icon: 'fa-bolt',   custom: false },
    { id: 'preset-indonesia',  name: 'Indonesia Pop',  query: 'indonesia pop 2024',  icon: 'fa-music',  custom: false },
    { id: 'preset-rock',       name: 'Rock Classics',  query: 'rock classics',       icon: 'fa-guitar', custom: false },
    { id: 'preset-jazz',       name: 'Jazz Lounge',    query: 'jazz lounge',         icon: 'fa-coffee', custom: false }
  ];

  /* ═══════════════════════════════════════════════
     STATE
     ═══════════════════════════════════════════════ */
  const State = {
    audio: null,
    currentTrack: null,
    queue: [],
    queueIndex: -1,
    isPlaying: false,
    progressSec: 0,
    durationSec: 0,
    volume: 0.7,
    muted: false,
    shuffle: false,
    repeat: 'off',
    likedIds: new Set(),
    likedTracks: [],
    recentTracks: [],
    recentAlbums: [],
    recentArtists: [],
    customPlaylists: [],
    searchHistory: [],
    settings: {
      quality: 'normal',
      crossfade: false,
      gapless: true,
      autoplay: true,
      notif: false,
      bass: 50, mid: 50, treble: 50
    },
    profile: {
      name: 'Pengguna IRGXYMODS',
      email: 'user@irgxymods.my.id',
      avatar: '',
      type: 'Free'
    },
    listenSeconds: 0,
    playStartTime: null,
    trackCache: new Map(),
    albumCache: new Map(),
    artistCache: new Map(),
    currentView: 'home',
    currentParam: null,
    currentTracks: [],
    libraryTab: 'playlist',
    searchFilter: 'all',
    searchCurrentQuery: '',
    lyrics: [],
    lyricsTrackId: null,
    loadingAudio: null,
    contextMenuTrackId: null,
    pendingTrackForPlaylist: null,
    _pendingAutoPlay: null,
    initialized: false,
    lyricsRequestSeq: 0,
    sleepTimerId: null,
    sleepEndsAt: null,
    _batteryProbeId: null,
    _healthCache: { ts: 0, ok: true }
  };

  /* ═══════════════════════════════════════════════
     AUDIO ELEMENT — v5.4
     ═══════════════════════════════════════════════ */
  function ensureAudio() {
    if (State.audio) return State.audio;

    let audio = document.getElementById('spAudio');
    if (!audio) {
      audio = new Audio();
      audio.id = 'spAudio';
      document.body.appendChild(audio);
      console.warn('[Spotify] #spAudio tidak ada di DOM — fallback new Audio()');
    }

    /* ✅ FIX #8 — same-origin proxy + playsinline */
    audio.preload = 'auto';
    audio.crossOrigin = null;
    audio.playsInline = true;
    audio.setAttribute('playsinline', '');
    audio.volume = State.muted ? 0 : State.volume;

    /* ─── timeupdate: State + UI + debug log tiap 30s ─── */
    audio.addEventListener('timeupdate', () => {
      State.progressSec = audio.currentTime || 0;
      updateProgressUI();
      if (State.lyrics.length) syncLyrics();

      /* ✅ FIX #5 — debug log tiap 30s */
      const sec = Math.floor(audio.currentTime || 0);
      if (sec > 0 && sec % 30 === 0 && audio._lastLogSec !== sec) {
        audio._lastLogSec = sec;
        const b = audio.buffered;
        console.log('[Spotify] playback:', {
          currentTime: Number(audio.currentTime.toFixed(2)),
          duration: isFinite(audio.duration) ? Number(audio.duration.toFixed(2)) : audio.duration,
          buffered: (b && b.length) ? Number(b.end(b.length - 1).toFixed(2)) : 0,
          readyState: audio.readyState,
          networkState: audio.networkState
        });
      }
    });

    /* ─── loadedmetadata: duration + debug log ─── */
    audio.addEventListener('loadedmetadata', () => {
      const d = audio.duration;
      State.durationSec = (isFinite(d) && d > 0)
        ? d
        : Math.max(1, (State.currentTrack?.durationMs || CONFIG.fallbackDurationMs) / 1000);

      /* ✅ FIX #5 — debug log metadata */
      console.log('[Spotify] loadedmetadata:', {
        src: (audio.src || '').slice(0, 90),
        duration: isFinite(d) ? Number(d.toFixed(2)) : d,
        readyState: audio.readyState,
        networkState: audio.networkState
      });

      updateProgressUI();
    });

    /* ─── progress: buffer indicator (v5.4) ─── */
    audio.addEventListener('progress', () => {
      const buf = $('#spNowProgressBuffer');
      if (!buf) return;
      const d = audio.duration;
      if (!isFinite(d) || d <= 0) return;
      const b = audio.buffered;
      if (!b || !b.length) return;
      try {
        const end = b.end(b.length - 1);
        const pct = Math.min(100, (end / d) * 100);
        buf.style.width = pct + '%';
      } catch {}
    });

    /* ─── play ─── */
    audio.addEventListener('play', () => {
      State.isPlaying = true;
      State.playStartTime = Date.now();
      if (State.currentTrack) State.currentTrack._audioRetries = 0;
      updatePlayPauseUI();
    });

    /* ─── pause ─── */
    audio.addEventListener('pause', () => {
      State.isPlaying = false;
      if (State.playStartTime) {
        State.listenSeconds += (Date.now() - State.playStartTime) / 1000;
        State.playStartTime = null;
        LS.set(KEYS.listenTime, State.listenSeconds);
      }
      updatePlayPauseUI();
    });

    /* ─── ended ─── */
    audio.addEventListener('ended', () => {
      if (State.repeat === 'track') {
        audio.currentTime = 0;
        audio.play().catch(() => {});
        return;
      }
      State.isPlaying = false;
      updatePlayPauseUI();
      if (State.repeat === 'context') {
        playNext();
      } else if (State.queue.length > 1 && State.queueIndex < State.queue.length - 1) {
        playNext();
      }
    });

    /* ─── stalled / waiting: feedback ─── */
    audio.addEventListener('stalled', () => {
      console.warn('[Spotify] audio STALLED — network lambat / backend throttle');
      toast('Streaming lambat, menunggu buffer...', 'warning');
    });
    audio.addEventListener('waiting', () => {
      console.warn('[Spotify] audio WAITING — buffering');
    });

    /* ─── error handler v5.4 (3-tier retry + diag) ─── */
    audio.addEventListener('error', async () => {
      if (State.loadingAudio) return;
      const track = State.currentTrack;
      if (!track) return;

      if (!track._audioRetries) track._audioRetries = 0;
      track._audioRetries++;

      console.warn('[Spotify] audio error — retry', track._audioRetries, {
        src: (audio.src || '').slice(0, 90),
        error: audio.error ? { code: audio.error.code, message: audio.error.message } : null
      });

      /* ── Cek /diag untuk deteksi IP throttled (retry 1 & 2) ── */
      if (track.videoId && track._audioRetries <= 2) {
        try {
          const diagRes = await fetch(
            `${CONFIG.apiBase}/api/youtube/diag?id=${encodeURIComponent(track.videoId)}`,
            { cache: 'no-store' }
          );
          if (diagRes.ok) {
            const diag = await diagRes.json();
            console.log('[Spotify] diag verdict:', diag.verdict, diag.hint || '');

            if (diag.verdict === 'throttled' || diag.verdict === 'blocked') {
              toast('Server IP diblokir YouTube. Coba lagi nanti atau pakai jaringan lain.', 'warning');
              if (track.previewUrl && audio.src !== track.previewUrl) {
                track.audioUrl = track.previewUrl;
                track.source = 'itunes-preview';
                audio.src = track.previewUrl;
                audio.play().catch(() => {});
                return;
              }
            }
          }
        } catch (e) {
          console.warn('[Spotify] diag check failed:', e.message);
        }
      }

      /* ── Retry chain 1-2: /audio direct retry → re-resolve ── */
      if (track._audioRetries <= 2) {
        /* 1. Direct retry /audio?id= dengan cache-buster */
        if (track.videoId && (audio.src || '').includes('/audio?id=')) {
          toast('Memuat ulang audio...', 'info');
          const retryUrl = `${CONFIG.apiBase}/api/youtube/audio?id=${encodeURIComponent(track.videoId)}&_t=${Date.now()}`;
          audio.src = retryUrl;
          audio.load();
          try { await audio.play(); return; } catch {}
        }

        /* 2. Re-resolve dari /stream (dapat videoId baru) */
        track.audioUrl = null;
        try {
          const newUrl = await resolveAudioForTrack(track);
          audio.src = newUrl;
          audio.load();
          try { await audio.play(); return; } catch {}
        } catch {}
      }

      /* ── Tier 3: preview fallback ── */
      if (track.previewUrl && audio.src !== track.previewUrl) {
        track.audioUrl = track.previewUrl;
        track.source = 'itunes-preview';
        audio.src = track.previewUrl;
        audio.load();
        try { await audio.play(); } catch {}
        toast('Fallback ke preview 30s', 'info');
        return;
      }

      toast('Audio gagal diputar. Coba lagu lain.', 'error');
      State.isPlaying = false;
      updatePlayPauseUI();
    });

    State.audio = audio;
    return audio;
  }

  /* ═══════════════════════════════════════════════
     HEALTH PRE-CHECK (v5.4)
     ═══════════════════════════════════════════════ */
  async function checkBackendHealth() {
    const now = Date.now();
    if (now - State._healthCache.ts < 60000) {
      return State._healthCache.ok;
    }
    try {
      const res = await fetch(`${CONFIG.apiBase}/api/youtube/health`, { cache: 'no-store' });
      State._healthCache = { ts: now, ok: res.ok };
      if (!res.ok) {
        console.warn('[Spotify] Backend health check gagal:', res.status);
      }
      return res.ok;
    } catch (e) {
      State._healthCache = { ts: now, ok: false };
      console.warn('[Spotify] Backend health check error:', e.message);
      return false;
    }
  }

  /* ═══════════════════════════════════════════════
     ITUNES API
     ═══════════════════════════════════════════════ */
  async function itunesFetch(path) {
    const url = path.startsWith('http') ? path : `${CONFIG.itunes}${path}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`iTunes HTTP ${res.status}`);
    return res.json();
  }

  async function itunesSearch(term, entity = 'song', limit = 20) {
    const url = `${CONFIG.itunes}/search?term=${encodeURIComponent(term)}&media=music&entity=${entity}&limit=${limit}&country=${CONFIG.country}`;
    const data = await itunesFetch(url);
    return data.results || [];
  }

  async function itunesLookup(id, entity = null) {
    const url = `${CONFIG.itunes}/lookup?id=${encodeURIComponent(id)}${entity ? `&entity=${entity}` : ''}&country=${CONFIG.country}`;
    const data = await itunesFetch(url);
    return data.results || [];
  }

  function normalizeTrack(item) {
    if (!item || !item.trackId) return null;
    const id = String(item.trackId);
    const artwork = (item.artworkUrl100 || item.artworkUrl60 || '').replace('100x100', '600x600');
    const artworkSmall = item.artworkUrl100 || item.artworkUrl60 || '';
    const track = {
      id,
      trackId: id,
      name: item.trackName || 'Tanpa Judul',
      artist: item.artistName || 'Unknown',
      artistId: item.artistId ? String(item.artistId) : '',
      album: item.collectionName || '',
      albumId: item.collectionId ? String(item.collectionId) : '',
      artwork: safeUrl(artwork),
      artworkSmall: safeUrl(artworkSmall),
      previewUrl: item.previewUrl || '',
      durationMs: item.trackTimeMillis || CONFIG.fallbackDurationMs,
      audioUrl: null,
      source: null,
      resolver: null,
      videoId: null,
      uri: item.trackViewUrl || ''
    };
    State.trackCache.set(id, track);
    return track;
  }

  function normalizeAlbum(item) {
    if (!item || !item.collectionId) return null;
    const id = String(item.collectionId);
    const album = {
      id,
      albumId: id,
      name: item.collectionName || 'Album',
      artist: item.artistName || 'Unknown',
      artistId: item.artistId ? String(item.artistId) : '',
      artwork: safeUrl((item.artworkUrl100 || '').replace('100x100', '600x600')),
      artworkSmall: safeUrl(item.artworkUrl100 || ''),
      year: (item.releaseDate || '').slice(0, 4),
      trackCount: item.trackCount || 0
    };
    State.albumCache.set(id, album);
    return album;
  }

  function normalizeArtist(item) {
    if (!item || !item.artistId) return null;
    const id = String(item.artistId);
    const artist = {
      id,
      artistId: id,
      name: item.artistName || 'Artist',
      genre: item.primaryGenreName || '',
      artwork: safeUrl((item.artworkUrl100 || '').replace('100x100', '600x600')),
      artworkSmall: safeUrl(item.artworkUrl100 || '')
    };
    State.artistCache.set(id, artist);
    return artist;
  }

  /* ═══════════════════════════════════════════════
     AUDIO RESOLVE — v5.4 (PROXY /audio?id=)
     ═══════════════════════════════════════════════ */
  function resolveAudioForTrack(track) {
    if (track.audioUrl) return Promise.resolve(track.audioUrl);
    if (track._resolvePromise) return track._resolvePromise;

    track._resolvePromise = (async () => {
      const q = `${track.name} ${track.artist}`.trim();

      /* ── TIER 0: /stream → build /audio?id=VIDEO_ID ── */
      try {
        const url = `${CONFIG.apiBase}/api/youtube/stream?q=${encodeURIComponent(q)}`;
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();

          const vid = data && data.videoId;
          const validVid = typeof vid === 'string' && vid.length >= 11;

          if (data && data.success && validVid) {
            /* ✅ FIX #1 — pakai PROXY, BUKAN data.audioUrl */
            const proxyUrl = `${CONFIG.apiBase}/api/youtube/audio?id=${encodeURIComponent(vid)}`;
            track.audioUrl = proxyUrl;

            /* ✅ FIX #2 — metadata sinkron */
            track.videoId   = vid;
            track.source    = data.source || 'youtube';
            track.resolver  = data.resolver || data.source || 'innertube';
            track.itag      = data.itag;
            track.client    = data.client;
            track._audioRetries = 0;

            if (data.duration && data.duration > 0) {
              track.durationMs = Math.round(data.duration * 1000);
            }
            if (data.artwork)   track.artwork   = data.artwork;
            if (data.thumbnail) track.thumbnail = data.thumbnail;

            console.log('[Spotify] ✓ Resolved via /audio proxy:', proxyUrl, {
              videoId: vid,
              duration: data.duration,
              itag: data.itag,
              source: data.source,
              resolver: data.resolver
            });
            return proxyUrl;
          }
          console.warn('[Spotify] /stream OK tapi videoId invalid:', {
            vid, keys: Object.keys(data || {})
          });
        } else {
          console.warn('[Spotify] /stream HTTP', res.status);
        }
      } catch (e) {
        console.warn('[Spotify] /stream fetch error:', e.message);
      }

      /* ── TIER 1: /stream?force=1 → direct audioUrl (last resort) ── */
      try {
        const url2 = `${CONFIG.apiBase}/api/youtube/stream?q=${encodeURIComponent(q)}&force=1`;
        const res2 = await fetch(url2, { cache: 'no-store' });
        if (res2.ok) {
          const d = await res2.json();
          if (d && d.success && d.audioUrl) {
            track.audioUrl = d.audioUrl;
            track.source = 'youtube-direct';
            track.videoId = d.videoId || '';
            if (d.duration && d.duration > 0) {
              track.durationMs = Math.round(d.duration * 1000);
            }
            console.warn('[Spotify] ⚠ Fallback DIRECT audioUrl (kemungkinan throttle ~60s)');
            return d.audioUrl;
          }
        }
      } catch (e) {
        console.warn('[Spotify] force=1 failed:', e.message);
      }

      /* ── TIER 2: iTunes preview 30s (last resort) ── */
      if (track.previewUrl) {
        track.audioUrl = track.previewUrl;
        track.source = 'itunes-preview';
        console.warn('[Spotify] ⚠ Fallback previewUrl (30s only)');
        return track.previewUrl;
      }

      throw new Error('Audio tidak tersedia untuk lagu ini');
    })().finally(() => {
      track._resolvePromise = null;
    });

    return track._resolvePromise;
  }

  /* ═══════════════════════════════════════════════
     LYRICS — backend → LRCLIB → mock
     ═══════════════════════════════════════════════ */
  async function fetchLyrics(track) {
    if (!track) return [];
    const q = `${track.name} ${track.artist}`.trim();

    try {
      const url = `${CONFIG.apiBase}/api/youtube/lyrics?q=${encodeURIComponent(q)}`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        if (data && data.success && data.lyrics) {
          if (data.lyrics.syncedLyrics) return parseLRC(data.lyrics.syncedLyrics);
          if (data.lyrics.plainLyrics) {
            return data.lyrics.plainLyrics.split('\n').filter(Boolean).map((text, i) => ({
              time: i * 4, text
            }));
          }
        }
      }
    } catch (e) {
      console.warn('[Spotify] Backend lyrics gagal:', e.message);
    }

    try {
      const url = `${CONFIG.lrclib}/api/search?q=${encodeURIComponent(q)}`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data) && data.length) {
          const best = data.find(d => d.syncedLyrics) || data[0];
          if (best.syncedLyrics) return parseLRC(best.syncedLyrics);
          if (best.plainLyrics) {
            return best.plainLyrics.split('\n').filter(Boolean).map((text, i) => ({
              time: i * 4, text
            }));
          }
        }
      }
    } catch (e) {
      console.warn('[Spotify] LRCLIB direct gagal:', e.message);
    }

    return generateMockLyrics(track);
  }

  function parseLRC(lrcText) {
    const lines = lrcText.split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      const m = line.match(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\](.*)/);
      if (m) {
        const min = parseInt(m[1], 10);
        const sec = parseInt(m[2], 10);
        const ms = m[3] ? parseInt(m[3].padEnd(3, '0').slice(0, 3), 10) : 0;
        const text = m[4].trim();
        if (text) {
          out.push({ time: min * 60 + sec + ms / 1000, text });
        }
      }
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  function generateMockLyrics(track) {
    return [
      { time: 0, text: `♪ ${track.name} ♪` },
      { time: 5, text: `by ${track.artist}` },
      { time: 12, text: '♪ Instrumental ♪' },
      { time: 25, text: 'Lirik tidak tersedia untuk lagu ini' },
      { time: 40, text: '♪ Instrumental ♪' }
    ];
  }

  function showLyricsSkeleton() {
    const container = $('#spLyricsLines');
    if (!container) return;
    const tmpl = $('#skeletonLyricTemplate');
    if (!tmpl) {
      container.innerHTML = '<p class="sp-lyrics-fallback">Memuat lirik...</p>';
      return;
    }
    container.innerHTML = '';
    for (let i = 0; i < 6; i++) {
      const node = tmpl.content.cloneNode(true);
      container.appendChild(node);
    }
  }

  function renderLyrics(track, lines) {
    const container = $('#spLyricsLines');
    if (!container) return;
    if (!lines || !lines.length) {
      container.innerHTML = '<p class="sp-lyrics-fallback">Pilih lagu untuk melihat lirik</p>';
      return;
    }
    container.innerHTML = lines.map((l, i) => `
      <p class="sp-lyrics-line" data-index="${i}" data-time="${l.time}">${esc(l.text)}</p>
    `).join('');
    State.lyrics = lines;
    syncLyrics();
  }

  function syncLyrics() {
    const container = $('#spLyricsLines');
    if (!container || !State.lyrics.length) return;

    const current = State.progressSec;
    const lines = $$('.sp-lyrics-line', container);

    let activeIdx = -1;
    for (let i = 0; i < State.lyrics.length; i++) {
      if (State.lyrics[i].time <= current) activeIdx = i;
      else break;
    }

    lines.forEach((el, i) => {
      el.classList.toggle('active', i === activeIdx);
      el.classList.toggle('past', i < activeIdx);
    });

    if (activeIdx >= 0 && lines[activeIdx]) {
      const target = lines[activeIdx];
      const scroller = container.closest('.sp-now-lyrics') || container.parentElement || container;

      const targetRect = target.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const targetTopInScroller = (targetRect.top - scrollerRect.top) + scroller.scrollTop;
      const offset = targetTopInScroller - scroller.clientHeight / 2 + targetRect.height / 2;

      try {
        if (scroller.scrollTo) {
          scroller.scrollTo({ top: Math.max(0, offset), behavior: 'smooth' });
        } else {
          scroller.scrollTop = Math.max(0, offset);
        }
      } catch {
        scroller.scrollTop = Math.max(0, offset);
      }
    }
  }

  /* ═══════════════════════════════════════════════
     LIKED / PLAYLIST / RECENT
     ═══════════════════════════════════════════════ */
  function toggleLike(trackId, trackObj = null) {
    if (!trackId) return;
    const isLiked = State.likedIds.has(trackId);
    if (isLiked) {
      State.likedIds.delete(trackId);
      State.likedTracks = State.likedTracks.filter(t => t.id !== trackId);
    } else {
      State.likedIds.add(trackId);
      const track = trackObj || State.trackCache.get(trackId);
      if (track && !State.likedTracks.some(t => t.id === trackId)) {
        State.likedTracks.unshift(track);
      }
    }
    LS.set(KEYS.likedIds, Array.from(State.likedIds));
    LS.set(KEYS.likedTracks, State.likedTracks);
    updateLikeUI();
    syncTrackLikeButtons();
    toast(isLiked ? 'Dihapus dari Lagu Disukai' : 'Ditambahkan ke Lagu Disukai', 'success');
    if (State.currentView === 'liked') showLiked();
    if (State.currentView === 'library' && State.libraryTab === 'liked') renderLibraryLiked();
  }

  function syncTrackLikeButtons() {
    $$('.sp-track').forEach(el => {
      const id = el.dataset.trackId;
      if (!id) return;
      const btn = el.querySelector('.sp-track-actions button[data-action="like"], .sp-track-actions button');
      if (!btn) return;
      const liked = State.likedIds.has(id);
      btn.classList.toggle('liked', liked);
      btn.setAttribute('aria-pressed', liked ? 'true' : 'false');
      const icon = btn.querySelector('i');
      if (icon) icon.className = liked ? 'fas fa-heart' : 'far fa-heart';
    });
  }

  function recordRecentTrack(track) {
    if (!track) return;
    State.recentTracks = [track, ...State.recentTracks.filter(t => t.id !== track.id)].slice(0, 50);
    LS.set(KEYS.recentTracks, State.recentTracks);
  }

  function recordRecentAlbum(album) {
    if (!album) return;
    State.recentAlbums = [album, ...State.recentAlbums.filter(a => a.id !== album.id)].slice(0, 30);
    LS.set(KEYS.recentAlbums, State.recentAlbums);
  }

  function recordRecentArtist(artist) {
    if (!artist) return;
    State.recentArtists = [artist, ...State.recentArtists.filter(a => a.id !== artist.id)].slice(0, 30);
    LS.set(KEYS.recentArtists, State.recentArtists);
  }

  function recordSearchHistory(q) {
    if (!q || q.trim().length < 2) return;
    const clean = q.trim();
    State.searchHistory = [clean, ...State.searchHistory.filter(x => x !== clean)].slice(0, 10);
    LS.set(KEYS.searchHistory, State.searchHistory);
  }

  function clearSearchHistory() {
    State.searchHistory = [];
    LS.set(KEYS.searchHistory, []);
  }

  function createPlaylist(name, desc) {
    if (!name || !name.trim()) return null;
    const pl = {
      id: 'custom-' + Date.now(),
      name: name.trim(),
      description: (desc || '').trim(),
      tracks: [],
      icon: 'fa-star',
      custom: true,
      createdAt: Date.now()
    };
    State.customPlaylists.push(pl);
    LS.set(KEYS.customPlaylists, State.customPlaylists);
    return pl;
  }

  function deletePlaylist(id) {
    State.customPlaylists = State.customPlaylists.filter(p => p.id !== id);
    LS.set(KEYS.customPlaylists, State.customPlaylists);
  }

  function addToPlaylist(trackId, playlistId) {
    const pl = State.customPlaylists.find(p => p.id === playlistId);
    if (!pl) return false;
    if (!Array.isArray(pl.tracks)) pl.tracks = [];
    if (pl.tracks.some(t => t.id === trackId)) return false;
    const track = State.trackCache.get(trackId);
    if (!track) return false;
    pl.tracks.unshift(track);
    LS.set(KEYS.customPlaylists, State.customPlaylists);
    return true;
  }

  function removeFromPlaylist(trackId, playlistId) {
    const pl = State.customPlaylists.find(p => p.id === playlistId);
    if (!pl || !Array.isArray(pl.tracks)) return false;
    const before = pl.tracks.length;
    pl.tracks = pl.tracks.filter(t => t.id !== trackId);
    if (pl.tracks.length !== before) {
      LS.set(KEYS.customPlaylists, State.customPlaylists);
      return true;
    }
    return false;
  }

  function getAllPlaylists() {
    return [...PRESET_PLAYLISTS, ...State.customPlaylists];
  }

  function migrateCustomPlaylists() {
    State.customPlaylists = State.customPlaylists.map(pl => {
      if (!Array.isArray(pl.tracks)) {
        if (Array.isArray(pl.trackIds)) {
          pl.tracks = pl.trackIds.map(id => State.trackCache.get(id)).filter(Boolean);
        } else {
          pl.tracks = [];
        }
        delete pl.trackIds;
      }
      return pl;
    });
  }

  /* ═══════════════════════════════════════════════
     NOTIFIKASI BROWSER
     ═══════════════════════════════════════════════ */
  function notifyTrackChange(track) {
    if (!State.settings.notif) return;
    if (!('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    try {
      new Notification(track.name, {
        body: track.artist,
        icon: track.artwork || '',
        silent: true,
        tag: 'spotify-track-change'
      });
    } catch {}
  }

  async function requestNotifPermission() {
    if (!('Notification' in window)) {
      toast('Browser tidak mendukung notifikasi', 'warning');
      return false;
    }
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') {
      toast('Notifikasi ditolak — ubah di pengaturan browser', 'warning');
      return false;
    }
    try {
      const perm = await Notification.requestPermission();
      return perm === 'granted';
    } catch { return false; }
  }

  /* ═══════════════════════════════════════════════
     SLEEP TIMER
     ═══════════════════════════════════════════════ */
  function setSleepTimer(minutes) {
    clearSleepTimer();
    if (!minutes || minutes <= 0) {
      toast('Timer tidur dimatikan', 'info');
      updateSleepTimerUI();
      return;
    }
    State.sleepEndsAt = Date.now() + minutes * 60000;
    State.sleepTimerId = setTimeout(() => {
      const audio = ensureAudio();
      try { audio.pause(); } catch {}
      toast('Timer tidur: musik dijeda', 'info');
      State.sleepEndsAt = null;
      State.sleepTimerId = null;
      updateSleepTimerUI();
    }, minutes * 60000);
    toast(`Timer tidur ${minutes} menit`, 'success');
    updateSleepTimerUI();
  }

  function clearSleepTimer() {
    if (State.sleepTimerId) {
      clearTimeout(State.sleepTimerId);
      State.sleepTimerId = null;
    }
    State.sleepEndsAt = null;
  }

  function updateSleepTimerUI() {
    const btn = $('#spNowSleepTimer');
    if (!btn) return;
    if (State.sleepTimerId) {
      btn.classList.add('active');
      btn.setAttribute('aria-label', 'Timer tidur aktif');
    } else {
      btn.classList.remove('active');
      btn.setAttribute('aria-label', 'Timer tidur');
    }
  }

  /* ═══════════════════════════════════════════════
     SHARE
     ═══════════════════════════════════════════════ */
  async function shareCurrentTrack() {
    const t = State.currentTrack;
    if (!t) { toast('Belum ada lagu', 'info'); return; }
    const text = `${t.name} — ${t.artist}`;
    const url = t.uri || `${window.location.origin}/html/spotify.html#/track/${t.id}`;

    if (navigator.share) {
      try {
        await navigator.share({ title: t.name, text, url });
        toast('Lagu dibagikan', 'success');
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }

    const ok = await copyToClipboard(`${text}\n${url}`);
    if (ok) {
      toast('Link disalin ke clipboard', 'success');
    } else {
      try { window.prompt('Salin link:', url); } catch {}
    }
  }

  /* ═══════════════════════════════════════════════
     BROWSER FULLSCREEN
     ═══════════════════════════════════════════════ */
  function toggleBrowserFullscreen() {
    const isFs = !!document.fullscreenElement;
    if (isFs) {
      (document.exitFullscreen?.() || Promise.resolve()).catch(() => {});
    } else {
      (document.documentElement.requestFullscreen?.() || Promise.resolve()).catch(() => {});
    }
  }

  function syncBrowserFullscreenUI() {
    const btn = $('#spNowFullscreenToggle');
    if (!btn) return;
    const isFs = !!document.fullscreenElement;
    btn.innerHTML = isFs ? '<i class="fas fa-compress"></i>' : '<i class="fas fa-expand"></i>';
    btn.setAttribute('aria-label', isFs ? 'Keluar dari layar penuh browser' : 'Masuk ke layar penuh browser');
  }

  /* ═══════════════════════════════════════════════
     LYRICS TOGGLE FULLSCREEN
     ═══════════════════════════════════════════════ */
  function toggleFullscreenLyrics() {
    const lyrics = $('#spNowLyrics');
    const btn = $('#spNowLyricsToggle');
    if (!lyrics) return;
    const isHidden = lyrics.style.display === 'none' || lyrics.hidden;
    if (isHidden) {
      lyrics.style.display = '';
      lyrics.hidden = false;
    } else {
      lyrics.style.display = 'none';
    }
    const showing = !isHidden;
    if (btn) {
      btn.setAttribute('aria-pressed', showing ? 'true' : 'false');
      btn.classList.toggle('active', showing);
    }
  }

  /* ═══════════════════════════════════════════════
     POPOVER TOGGLE
     ═══════════════════════════════════════════════ */
  function togglePopover(id) {
    const pop = document.getElementById(id);
    if (!pop) return;
    const wasHidden = pop.hidden;
    $$('.sp-now-popover').forEach(p => { if (p.id !== id) p.hidden = true; });
    pop.hidden = !wasHidden;

    const triggerMap = {
      'spNowSleepPopover': 'spNowSleepTimer',
      'spNowDevicePopover': 'spNowDevice',
      'spNowMorePopover': 'spNowMore'
    };
    Object.entries(triggerMap).forEach(([popId, btnId]) => {
      const btn = document.getElementById(btnId);
      if (btn) {
        const open = popId === id && !pop.hidden;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
    });
  }

  function closeAllPopovers() {
    $$('.sp-now-popover').forEach(p => { p.hidden = true; });
    ['spNowSleepTimer', 'spNowDevice', 'spNowMore'].forEach(id => {
      const btn = document.getElementById(id);
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
  }

  /* ═══════════════════════════════════════════════
     PLAYBACK — v5.4
     ═══════════════════════════════════════════════ */
  async function playTrack(track, contextTracks = null) {
    if (!track) { toast('Lagu tidak valid', 'error'); return; }
    if (State.loadingAudio === track.id) return;

    const audio = ensureAudio();
    const prevTrackId = State.currentTrack?.id;
    State.loadingAudio = track.id;
    toast(`Memuat: ${track.name}`, 'info');

    try {
      const audioUrl = await resolveAudioForTrack(track);

      State.currentTrack = track;
      State.durationSec = Math.max(1, (track.durationMs || CONFIG.fallbackDurationMs) / 1000);

      if (Array.isArray(contextTracks) && contextTracks.length) {
        State.queue = contextTracks.slice();
        State.queueIndex = contextTracks.findIndex(t => t.id === track.id);
        if (State.queueIndex < 0) { State.queue.unshift(track); State.queueIndex = 0; }
      } else {
        State.queue = [track];
        State.queueIndex = 0;
      }
      State.currentTracks = State.queue.slice();

      /* ✅ FIX #3 — set src + explicit load() → force Range 206 */
      audio.src = audioUrl;
      audio.volume = State.muted ? 0 : State.volume;
      audio.load();
      audio.currentTime = 0;
      if (!track._audioRetries) track._audioRetries = 0;

      await audio.play();
      State.isPlaying = true;
      updatePlayPauseUI();
      updateNowPlayingUI();
      updateFullscreenUI();
      recordRecentTrack(track);
      updateMediaSession(track);
      renderQueueIfOpen();

      if (prevTrackId !== track.id) notifyTrackChange(track);

      State.lyricsTrackId = track.id;
      State.lyrics = [];
      State.lyricsRequestSeq += 1;
      const seq = State.lyricsRequestSeq;

      showLyricsSkeleton();
      const lines = await fetchLyrics(track);
      if (State.lyricsRequestSeq === seq && State.lyricsTrackId === track.id) {
        renderLyrics(track, lines);
      }

      if (!State.settings.autoplay) audio.pause();

      /* ✅ FIX #9 — battery-safe probe: deteksi stuck <5s setelah 45s */
      if (State._batteryProbeId) clearTimeout(State._batteryProbeId);
      State._batteryProbeId = setTimeout(() => {
        const a = State.audio;
        if (a && State.isPlaying && a.currentTime < 5 &&
            (a.src || '').includes('/audio?id=')) {
          console.warn('[Spotify] ⚠ Stuck <5s setelah 45s — kemungkinan IP throttled atau visitor expired');
          toast('Streaming lambat. Coba skip atau cek /diag.', 'warning');
        }
      }, 45000);

    } catch (err) {
      console.error('[Spotify] Play error:', err);
      if (track) track.audioUrl = null;
      toast('Gagal memutar: ' + err.message, 'error');
      State.isPlaying = false;
      updatePlayPauseUI();
    } finally {
      State.loadingAudio = null;
    }
  }

  function togglePlay() {
    const audio = ensureAudio();
    if (!State.currentTrack) {
      let first = null;
      let ctx = [];
      if (State.currentTracks.length) {
        first = State.currentTracks[0];
        ctx = State.currentTracks;
      } else if (State.recentTracks.length) {
        first = State.recentTracks[0];
        ctx = State.recentTracks;
      } else if (State.likedTracks.length) {
        first = State.likedTracks[0];
        ctx = State.likedTracks;
      }
      if (first) playTrack(first, ctx);
      else toast('Pilih lagu terlebih dahulu', 'info');
      return;
    }
    if (audio.paused) {
      audio.play().then(() => {
        State.isPlaying = true;
        updatePlayPauseUI();
      }).catch(err => toast('Gagal play: ' + err.message, 'error'));
    } else {
      audio.pause();
      State.isPlaying = false;
      updatePlayPauseUI();
    }
  }

  function playNext() {
    if (!State.queue.length) return;

    let newIndex;
    if (State.shuffle && State.queue.length > 1) {
      newIndex = State.queueIndex;
      while (newIndex === State.queueIndex) {
        newIndex = Math.floor(Math.random() * State.queue.length);
      }
    } else {
      newIndex = State.queueIndex + 1;
      if (newIndex >= State.queue.length) {
        if (State.repeat === 'context') {
          newIndex = 0;
        } else {
          State.isPlaying = false;
          updatePlayPauseUI();
          return;
        }
      }
    }

    State.queueIndex = newIndex;
    const track = State.queue[State.queueIndex];
    if (track) playTrack(track, State.queue);
  }

  function playPrev() {
    const audio = ensureAudio();
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
      return;
    }
    if (!State.queue.length) return;
    State.queueIndex = (State.queueIndex - 1 + State.queue.length) % State.queue.length;
    const track = State.queue[State.queueIndex];
    if (track) playTrack(track, State.queue);
  }

  function seekTo(sec) {
    const audio = ensureAudio();
    const dur = (isFinite(audio.duration) && audio.duration > 0) ? audio.duration : State.durationSec;
    if (!dur) return;
    const target = Math.max(0, Math.min(dur, sec));
    try {
      audio.currentTime = target;
      State.progressSec = target;
      updateProgressUI();
    } catch {}
  }

  function seekBy(delta) {
    seekTo(State.progressSec + delta);
  }

  function setVolume(v) {
    State.volume = Math.max(0, Math.min(1, Number(v) || 0));
    LS.set(KEYS.volume, State.volume);
    const audio = ensureAudio();
    audio.volume = State.muted ? 0 : State.volume;
    updateVolumeUI();
  }

  function setVolumeBy(delta) {
    setVolume(State.volume + delta);
  }

  function toggleMute() {
    State.muted = !State.muted;
    LS.set(KEYS.muted, State.muted);
    const audio = ensureAudio();
    audio.volume = State.muted ? 0 : State.volume;
    updateVolumeUI();
  }

  function toggleShuffle() {
    State.shuffle = !State.shuffle;
    updateShuffleUI();
    toast(State.shuffle ? 'Acak aktif' : 'Acak nonaktif', 'info');
  }

  function cycleRepeat() {
    const modes = ['off', 'context', 'track'];
    State.repeat = modes[(modes.indexOf(State.repeat) + 1) % modes.length];
    updateRepeatUI();
    const labels = { off: 'Ulangi nonaktif', context: 'Ulangi semua', track: 'Ulangi satu lagu' };
    toast(labels[State.repeat], 'info');
  }

  /* ═══════════════════════════════════════════════
     UI UPDATERS — SYNCHRONIZED BAR + FULLSCREEN
     ═══════════════════════════════════════════════ */
  function updateProgressUI() {
    const pct = State.durationSec
      ? Math.min(100, Math.max(0, (State.progressSec / State.durationSec) * 100))
      : 0;

    const curText = formatTime(State.progressSec * 1000);
    const durText = formatTime(State.durationSec * 1000);
    const valText = `${curText} dari ${durText}`;

    /* Player bar */
    const fill = $('#spProgressFill');
    const handle = $('#spProgressHandle');
    if (fill) fill.style.width = pct + '%';
    if (handle) handle.style.left = pct + '%';
    const cur = $('#spTimeCur');
    const dur = $('#spTimeDur');
    if (cur) cur.textContent = curText;
    if (dur) dur.textContent = durText;
    const track = $('#spProgressTrack');
    if (track) {
      track.setAttribute('aria-valuenow', String(Math.round(pct)));
      track.setAttribute('aria-valuetext', valText);
    }

    /* Fullscreen mirror */
    const nowFill = $('#spNowProgressFill');
    const nowThumb = $('#spNowProgressThumb');
    if (nowFill) nowFill.style.width = pct + '%';
    if (nowThumb) nowThumb.style.left = pct + '%';
    const nowCur = $('#spNowTimeCur');
    const nowDur = $('#spNowTimeDur');
    if (nowCur) nowCur.textContent = curText;
    if (nowDur) nowDur.textContent = durText;
    const nowTrack = $('#spNowProgressTrack');
    if (nowTrack) {
      nowTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
      nowTrack.setAttribute('aria-valuetext', valText);
    }

    /* Buffer indicator (fullscreen) — fallback update */
    const buf = $('#spNowProgressBuffer');
    if (buf && State.audio && State.audio.buffered && State.audio.buffered.length) {
      try {
        const end = State.audio.buffered.end(State.audio.buffered.length - 1);
        const bufPct = State.durationSec ? Math.min(100, (end / State.durationSec) * 100) : 0;
        buf.style.width = bufPct + '%';
      } catch {}
    }
  }

  function updatePlayPauseUI() {
    const iconClass = State.isPlaying ? 'fas fa-pause' : 'fas fa-play';
    const ariaLabel = State.isPlaying ? 'Jeda' : 'Putar';

    const icon = $('#spPlayIcon');
    const btn = $('#spPlayPause');
    if (icon) icon.className = iconClass;
    if (btn) {
      btn.classList.toggle('playing', State.isPlaying);
      btn.setAttribute('aria-label', ariaLabel);
    }

    const nowIcon = $('#spNowPlayIcon');
    const nowBtn = $('#spNowPlayPause');
    if (nowIcon) nowIcon.className = iconClass;
    if (nowBtn) {
      nowBtn.classList.toggle('playing', State.isPlaying);
      nowBtn.setAttribute('aria-label', ariaLabel);
    }

    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = State.isPlaying ? 'playing' : 'paused'; } catch {}
    }
  }

  function updateNowPlayingUI() {
    const t = State.currentTrack;
    if (!t) return;

    const coverEl = $('#spNowCover');
    if (coverEl) {
      coverEl.innerHTML = t.artwork
        ? `<img src="${esc(t.artwork)}" alt="">`
        : '<i class="fas fa-music"></i>';
      if (t.artwork) {
        const img = coverEl.querySelector('img');
        attachImgFallback(img, 'fa-music');
      }
    }

    const nt = $('#spNowTitle');
    const na = $('#spNowArtist');
    if (nt) nt.textContent = t.name;
    if (na) na.textContent = t.artist;

    const ntLg = $('#spNowTitleLg');
    const naLg = $('#spNowArtistLg');
    if (ntLg) ntLg.textContent = t.name;
    if (naLg) naLg.textContent = t.artist;

    const bg = $('#spNowBg');
    if (bg) bg.style.backgroundImage = t.artwork ? `url("${t.artwork}")` : 'none';

    const lgCover = $('#spNowCoverLg');
    if (lgCover) {
      lgCover.innerHTML = t.artwork
        ? `<img src="${esc(t.artwork)}" alt="">`
        : '<i class="fas fa-music"></i>';
      if (t.artwork) {
        const img = lgCover.querySelector('img');
        attachImgFallback(img, 'fa-music');
      }
    }

    updateLikeUI();
    updateBadgeUI();
    $$('.sp-track').forEach(el => el.classList.toggle('playing', el.dataset.trackId === t.id));
  }

  function updateBadgeUI() {
    const badge = $('#spNowBadge');
    if (!badge) return;
    const t = State.currentTrack;
    if (t && (t.source === 'youtube' || t.source === 'youtube-direct')) {
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  function updateLikeUI() {
    const t = State.currentTrack;
    const liked = t ? State.likedIds.has(t.id) : false;

    const btn = $('#spLikeBtn');
    if (btn) {
      btn.classList.toggle('active', liked);
      btn.setAttribute('aria-pressed', liked ? 'true' : 'false');
      btn.setAttribute('aria-label', liked ? 'Hapus dari Lagu Disukai' : 'Suka lagu');
      btn.innerHTML = liked ? '<i class="fas fa-heart"></i>' : '<i class="far fa-heart"></i>';
    }

    const nowBtn = $('#spNowLike');
    if (nowBtn) {
      nowBtn.classList.toggle('active', liked);
      nowBtn.setAttribute('aria-pressed', liked ? 'true' : 'false');
      nowBtn.setAttribute('aria-label', liked ? 'Hapus dari Lagu Disukai' : 'Suka lagu');
      nowBtn.innerHTML = liked ? '<i class="fas fa-heart"></i>' : '<i class="far fa-heart"></i>';
    }
  }

  function updateShuffleUI() {
    const btn = $('#spShuffle');
    if (btn) {
      btn.classList.toggle('active', State.shuffle);
      btn.setAttribute('aria-pressed', State.shuffle ? 'true' : 'false');
    }
    const nowBtn = $('#spNowShuffle');
    if (nowBtn) {
      nowBtn.classList.toggle('active', State.shuffle);
      nowBtn.setAttribute('aria-pressed', State.shuffle ? 'true' : 'false');
    }
  }

  function updateRepeatUI() {
    const labels = { off: 'nonaktif', context: 'semua', track: 'satu lagu' };
    const ariaLabel = `Ulangi: ${labels[State.repeat]}`;
    const active = State.repeat !== 'off';
    const inner = State.repeat === 'track'
      ? '<i class="fas fa-redo"></i><sup style="font-size:0.6rem">1</sup>'
      : '<i class="fas fa-redo"></i>';

    const btn = $('#spRepeat');
    if (btn) {
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.setAttribute('aria-label', ariaLabel);
      btn.innerHTML = inner;
    }

    const nowBtn = $('#spNowRepeat');
    if (nowBtn) {
      nowBtn.classList.toggle('active', active);
      nowBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      nowBtn.setAttribute('aria-label', ariaLabel);
      nowBtn.innerHTML = inner;
    }
  }

  function updateVolumeUI() {
    const pct = State.muted ? 0 : State.volume * 100;
    const icon = (State.muted || State.volume === 0) ? 'fa-volume-mute'
      : State.volume < 0.4 ? 'fa-volume-down' : 'fa-volume-up';

    const fill = $('#spVolumeFill');
    if (fill) fill.style.width = pct + '%';
    const track = $('#spVolumeTrack');
    if (track) track.setAttribute('aria-valuenow', String(Math.round(pct)));
    const btn = $('#spVolumeBtn');
    if (btn) {
      btn.innerHTML = `<i class="fas ${icon}"></i>`;
      btn.setAttribute('aria-label', State.muted ? 'Aktifkan suara' : 'Bisukan');
    }

    const nowFill = $('#spNowVolumeFill');
    const nowThumb = $('#spNowVolumeThumb');
    if (nowFill) nowFill.style.width = pct + '%';
    if (nowThumb) nowThumb.style.left = pct + '%';
    const nowTrack = $('#spNowVolumeTrack');
    if (nowTrack) nowTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
    const nowIcon = $('#spNowVolumeIcon');
    if (nowIcon) nowIcon.className = `fas ${icon}`;
  }

  function updateFullscreenUI() {
    updatePlayPauseUI();
    updateProgressUI();
    updateLikeUI();
    updateShuffleUI();
    updateRepeatUI();
    updateVolumeUI();
    updateBadgeUI();
    updateSleepTimerUI();
  }

  function updateMediaSession(track) {
    if (!('mediaSession' in navigator) || !track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.name,
        artist: track.artist,
        album: track.album || 'IRGXYMODS',
        artwork: track.artwork ? [{ src: track.artwork, sizes: '600x600', type: 'image/jpeg' }] : []
      });
      navigator.mediaSession.setActionHandler('play', togglePlay);
      navigator.mediaSession.setActionHandler('pause', togglePlay);
      navigator.mediaSession.setActionHandler('previoustrack', playPrev);
      navigator.mediaSession.setActionHandler('nexttrack', playNext);
    } catch {}
  }

  /* ═══════════════════════════════════════════════
     TEMPLATE RENDERING
     ═══════════════════════════════════════════════ */
  function fillTrackRow(track, index) {
    const row = cloneTemplate('trackRowTemplate');
    if (!row) return null;
    row.dataset.trackId = track.id;
    row.dataset.albumId = track.albumId || '';
    row.dataset.artistId = track.artistId || '';
    row.setAttribute('aria-label', `${track.name} oleh ${track.artist}`);
    const numEl = row.querySelector('.sp-track-num-text');
    if (numEl) numEl.textContent = index + 1;
    const img = row.querySelector('.sp-track-img img');
    if (img) {
      if (track.artworkSmall) {
        img.src = track.artworkSmall;
        attachImgFallback(img, 'fa-music');
      }
      img.alt = track.name;
      img.loading = 'lazy';
    }
    const titleEl = row.querySelector('.sp-track-title');
    if (titleEl) titleEl.textContent = track.name;
    const artistEl = row.querySelector('.sp-track-artist');
    if (artistEl) artistEl.textContent = track.artist;
    const albumEl = row.querySelector('.sp-track-album');
    if (albumEl) albumEl.textContent = track.album || '';
    const durEl = row.querySelector('.sp-track-dur');
    if (durEl) durEl.textContent = formatTime(track.durationMs);
    const likeBtn = row.querySelector('.sp-track-actions button');
    if (likeBtn) {
      likeBtn.dataset.action = 'like';
      const liked = State.likedIds.has(track.id);
      likeBtn.setAttribute('aria-pressed', liked ? 'true' : 'false');
      if (liked) {
        likeBtn.classList.add('liked');
        const icon = likeBtn.querySelector('i');
        if (icon) icon.className = 'fas fa-heart';
      }
    }
    if (State.currentTrack && State.currentTrack.id === track.id) {
      row.classList.add('playing');
    }
    return row;
  }

  function renderTrackList(container, tracks, emptyEl = null) {
    if (!container) return;
    container.innerHTML = '';
    if (!tracks || !tracks.length) {
      if (emptyEl) emptyEl.hidden = false;
      return;
    }
    if (emptyEl) emptyEl.hidden = true;
    tracks.forEach((t, i) => {
      const row = fillTrackRow(t, i);
      if (row) container.appendChild(row);
    });
  }

  function renderCardGrid(container, items, type, emptyEl = null) {
    if (!container) return;
    container.innerHTML = '';
    if (!items || !items.length) {
      if (emptyEl) emptyEl.hidden = false;
      return;
    }
    if (emptyEl) emptyEl.hidden = true;

    items.forEach(item => {
      let card = null;
      if (type === 'track') {
        card = cloneTemplate('trackCardTemplate');
        if (!card) return;
        card.dataset.trackId = item.id;
        card.dataset.action = 'play';
        card.setAttribute('aria-label', `Putar ${item.name} oleh ${item.artist}`);
        const img = card.querySelector('.sp-card-img-wrap img');
        if (img) {
          if (item.artwork) {
            img.src = item.artwork;
            attachImgFallback(img, 'fa-music');
          }
          img.alt = item.name;
        }
        const title = card.querySelector('.sp-card-title'); if (title) title.textContent = item.name;
        const desc = card.querySelector('.sp-card-desc'); if (desc) desc.textContent = item.artist;
      } else if (type === 'album') {
        card = cloneTemplate('albumCardTemplate');
        if (!card) return;
        card.dataset.albumId = item.id;
        card.dataset.action = 'open-album';
        card.setAttribute('aria-label', `Buka album ${item.name}`);
        const img = card.querySelector('.sp-card-img-wrap img');
        if (img) {
          if (item.artwork) {
            img.src = item.artwork;
            attachImgFallback(img, 'fa-music');
          }
          img.alt = item.name;
        }
        const title = card.querySelector('.sp-card-title'); if (title) title.textContent = item.name;
        const desc = card.querySelector('.sp-card-desc');
        if (desc) desc.textContent = item.artist + (item.year ? ` • ${item.year}` : '');
      } else if (type === 'artist') {
        card = cloneTemplate('artistCardTemplate');
        if (!card) return;
        card.dataset.artistId = item.id;
        card.dataset.action = 'open-artist';
        card.setAttribute('aria-label', `Buka artis ${item.name}`);
        const img = card.querySelector('.sp-card-img-wrap img');
        if (img) {
          if (item.artwork) {
            img.src = item.artwork;
            attachImgFallback(img, 'fa-music');
          }
          img.alt = item.name;
        }
        const title = card.querySelector('.sp-card-title'); if (title) title.textContent = item.name;
      } else if (type === 'playlist') {
        card = cloneTemplate('playlistCardTemplate');
        if (!card) return;
        card.dataset.playlistId = item.id;
        card.dataset.action = 'open-playlist';
        card.setAttribute('aria-label', `Buka playlist ${item.name}`);
        const imgWrap = card.querySelector('.sp-card-img-wrap');
        if (item.custom) {
          if (imgWrap) {
            imgWrap.innerHTML =
              `<div style="width:100%;height:100%;background:linear-gradient(135deg,#1db954,#0e5c2b);display:flex;align-items:center;justify-content:center;font-size:2.5rem;color:#fff"><i class="fas ${item.icon || 'fa-star'}"></i></div>` +
              `<span class="sp-card-play" aria-hidden="true"><i class="fas fa-play"></i></span>`;
          }
        } else {
          const img = card.querySelector('.sp-card-img-wrap img');
          if (img) {
            if (item.artwork) {
              img.src = item.artwork;
              attachImgFallback(img, 'fa-music');
            }
            img.alt = item.name;
          }
        }
        const title = card.querySelector('.sp-card-title'); if (title) title.textContent = item.name;
        const desc = card.querySelector('.sp-card-desc');
        if (desc) desc.textContent = item.description || (item.custom ? 'Playlist kustom' : 'Playlist preset');
      }
      if (card) container.appendChild(card);
    });
  }

  /* ═══════════════════════════════════════════════
     VIEW SWITCHING
     ═══════════════════════════════════════════════ */
  function hideAllViews() {
    ['home', 'search', 'album', 'artist', 'playlist', 'library', 'liked', 'recent', 'profile'].forEach(name => {
      const el = document.getElementById('spView' + name.charAt(0).toUpperCase() + name.slice(1));
      if (el) el.hidden = true;
    });
  }

  function showView(name) {
    hideAllViews();
    const el = document.getElementById('spView' + name.charAt(0).toUpperCase() + name.slice(1));
    if (el) el.hidden = false;
    const vc = $('#spViewContainer');
    if (vc) vc.scrollTop = 0;
  }

  function updateSidebarActive(route) {
    $$('.sp-nav-item').forEach(el => {
      el.classList.toggle('active', el.dataset.route === route);
    });
  }

  /* ═══════════════════════════════════════════════
     VIEW: HOME
     ═══════════════════════════════════════════════ */
  async function showHome() {
    showView('home');
    updateSidebarActive('home');
    State.currentView = 'home';
    State.currentParam = null;
    State._pendingAutoPlay = null;
    State.currentTracks = [];

    const greetingEl = $('#spHomeGreeting');
    if (greetingEl) greetingEl.innerHTML = `${greeting()} <span>🎵</span>`;

    const quickEl = $('#spQuickTiles');
    if (quickEl) {
      const tiles = [
        { name: 'Lagu Disukai', icon: 'heart', route: 'liked' },
        { name: 'Terakhir Diputar', icon: 'history', route: 'recent' },
        { name: 'Koleksi Saya', icon: 'book', route: 'library' },
        { name: 'Cari Musik', icon: 'search', route: 'search' }
      ];
      quickEl.innerHTML = tiles.map(t => `
        <div class="sp-quick-tile" data-route="${t.route}" role="button" tabindex="0">
          <div class="sp-quick-tile-icon"><i class="fas fa-${t.icon}"></i></div>
          <span>${t.name}</span>
          <button class="sp-quick-play" type="button" data-route="${t.route}" aria-label="Buka ${t.name}">
            <i class="fas fa-play"></i>
          </button>
        </div>
      `).join('');
    }

    const recentEl = $('#spHomeRecent');
    if (recentEl) {
      const recent = State.recentTracks.slice(0, 8);
      if (recent.length) {
        renderCardGrid(recentEl, recent, 'track');
      } else {
        recentEl.innerHTML = '<div class="sp-empty" style="padding:20px"><p style="margin:0">Belum ada riwayat. Putar lagu untuk memulai.</p></div>';
      }
    }

    const recEl = $('#spHomeRecommended');
    if (recEl) {
      recEl.innerHTML = '<div class="sp-skeleton sp-skeleton-card" style="height:220px"></div>'.repeat(5);
      try {
        const results = await itunesSearch('top hits 2024', 'song', 12);
        const tracks = results.map(normalizeTrack).filter(Boolean);
        renderCardGrid(recEl, tracks, 'track');
      } catch (e) {
        recEl.innerHTML = '<div class="sp-empty" style="padding:20px"><p style="margin:0">Gagal memuat rekomendasi</p></div>';
      }
    }

    const mixEl = $('#spHomeTopMix');
    if (mixEl) {
      renderCardGrid(mixEl, PRESET_PLAYLISTS.slice(0, 6), 'playlist');
    }
  }

  /* ═══════════════════════════════════════════════
     VIEW: SEARCH
     ═══════════════════════════════════════════════ */
  async function showSearch(query) {
    showView('search');
    updateSidebarActive('search');
    State.currentView = 'search';
    State.currentParam = query || '';
    State._pendingAutoPlay = null;

    $$('#spSearchFilters .sp-chip').forEach(c => {
      c.classList.toggle('active', c.dataset.filter === State.searchFilter);
      c.setAttribute('aria-selected', c.dataset.filter === State.searchFilter);
    });

    const historyEl = $('#spSearchHistory');
    const historySec = $('#spSearchHistorySection');
    if (historyEl && historySec) {
      if (State.searchHistory.length) {
        historySec.hidden = false;
        const chips = State.searchHistory.map(q =>
          `<button class="sp-chip" type="button" data-search="${esc(q)}">${esc(q)}</button>`
        ).join('');
        historyEl.innerHTML = chips +
          `<button class="sp-chip" type="button" id="spClearHistory" style="background:rgba(239,68,68,0.15);color:#f87171"><i class="fas fa-trash"></i> Hapus Semua</button>`;
      } else {
        historySec.hidden = true;
      }
    }

    if (!query) {
      State.searchCurrentQuery = '';
      State.currentTracks = [];
      $('#spSearchResults').innerHTML = '';
      $('#spSearchEmpty').hidden = true;
      $('#spSearchSkeleton').hidden = true;
      return;
    }

    State.searchCurrentQuery = query;
    recordSearchHistory(query);

    $('#spSearchSkeleton').hidden = false;
    $('#spSearchResults').innerHTML = '';
    $('#spSearchEmpty').hidden = true;

    try {
      const [songResults, albumResults, artistResults] = await Promise.all([
        itunesSearch(query, 'song', CONFIG.searchLimit).catch(() => []),
        itunesSearch(query, 'album', 15).catch(() => []),
        itunesSearch(query, 'musicArtist', 10).catch(() => [])
      ]);

      const tracks = songResults.map(normalizeTrack).filter(Boolean);
      const albums = albumResults.map(normalizeAlbum).filter(Boolean);
      const artists = artistResults.map(normalizeArtist).filter(Boolean);

      $('#spSearchSkeleton').hidden = true;
      _lastSearchData = { tracks, albums, artists, query };
      renderSearchFiltered();
    } catch (e) {
      $('#spSearchSkeleton').hidden = true;
      $('#spSearchEmpty').hidden = false;
      toast('Pencarian gagal: ' + e.message, 'error');
    }
  }

  let _lastSearchData = { tracks: [], albums: [], artists: [], query: '' };

  function renderSearchFiltered() {
    const { tracks, albums, artists, query } = _lastSearchData;
    const resultsEl = $('#spSearchResults');
    const emptyEl = $('#spSearchEmpty');
    if (!resultsEl) return;

    const filter = State.searchFilter;
    let html = '';
    let totalCount = 0;

    if ((filter === 'all' || filter === 'track') && tracks.length) {
      totalCount += tracks.length;
      html += `<section class="sp-section">
        <div class="sp-section-head"><h2 class="sp-section-title">Lagu</h2></div>
        <div class="sp-tracklist" id="spSearchTrackList"></div>
      </section>`;
    }
    if ((filter === 'all' || filter === 'album') && albums.length) {
      totalCount += albums.length;
      html += `<section class="sp-section">
        <div class="sp-section-head"><h2 class="sp-section-title">Album</h2></div>
        <div class="sp-grid sp-card-grid" id="spSearchAlbumGrid"></div>
      </section>`;
    }
    if ((filter === 'all' || filter === 'artist') && artists.length) {
      totalCount += artists.length;
      html += `<section class="sp-section">
        <div class="sp-section-head"><h2 class="sp-section-title">Artis</h2></div>
        <div class="sp-grid sp-card-grid" id="spSearchArtistGrid"></div>
      </section>`;
    }
    if (filter === 'all' || filter === 'playlist') {
      const playlists = getAllPlaylists().filter(p =>
        p.name.toLowerCase().includes(query.toLowerCase())
      );
      if (playlists.length) {
        totalCount += playlists.length;
        html += `<section class="sp-section">
          <div class="sp-section-head"><h2 class="sp-section-title">Playlist</h2></div>
          <div class="sp-grid sp-card-grid" id="spSearchPlaylistGrid"></div>
        </section>`;
      }
    }

    if (totalCount === 0) {
      resultsEl.innerHTML = '';
      emptyEl.hidden = false;
      return;
    }

    emptyEl.hidden = true;
    resultsEl.innerHTML = html;

    const trackListEl = $('#spSearchTrackList');
    if (trackListEl) {
      State.currentTracks = tracks.slice(0, 20);
      renderTrackList(trackListEl, State.currentTracks);
    }

    const albumGridEl = $('#spSearchAlbumGrid');
    if (albumGridEl) renderCardGrid(albumGridEl, albums.slice(0, 12), 'album');

    const artistGridEl = $('#spSearchArtistGrid');
    if (artistGridEl) renderCardGrid(artistGridEl, artists.slice(0, 8), 'artist');

    const playlistGridEl = $('#spSearchPlaylistGrid');
    if (playlistGridEl) {
      const playlists = getAllPlaylists().filter(p =>
        p.name.toLowerCase().includes(query.toLowerCase())
      );
      renderCardGrid(playlistGridEl, playlists, 'playlist');
    }
  }

  /* ═══════════════════════════════════════════════
     VIEW: ALBUM
     ═══════════════════════════════════════════════ */
  async function showAlbum(albumId) {
    showView('album');
    updateSidebarActive('');
    State.currentView = 'album';
    State.currentParam = albumId;

    const tracksEl = $('#spAlbumTracks');
    if (tracksEl) tracksEl.innerHTML = '<div class="sp-skeleton sp-skeleton-row"></div>'.repeat(5);

    try {
      const results = await itunesLookup(albumId, 'song');
      const albumInfo = results.find(r => r.wrapperType === 'collection') || results[0];
      const trackItems = results.filter(r => r.wrapperType === 'track');
      const album = normalizeAlbum(albumInfo);
      const tracks = trackItems.map(normalizeTrack).filter(Boolean);

      if (album) {
        recordRecentAlbum(album);
        const coverEl = $('#spAlbumCover');
        if (coverEl) {
          coverEl.innerHTML = album.artwork
            ? `<img src="${esc(album.artwork)}" alt="${esc(album.name)}">`
            : '';
          if (album.artwork) {
            const img = coverEl.querySelector('img');
            attachImgFallback(img, 'fa-compact-disc');
          }
        }
        $('#spAlbumTitle').textContent = album.name;
        $('#spAlbumMeta').innerHTML =
          `<strong>${esc(album.artist)}</strong>${album.year ? `<span>${album.year}</span>` : ''}<span>${tracks.length} lagu</span>`;
      }

      State.currentTracks = tracks;
      renderTrackList(tracksEl, tracks);

      const playAllBtn = $('#spAlbumPlayAll');
      if (playAllBtn) {
        playAllBtn.onclick = () => { if (tracks.length) playTrack(tracks[0], tracks); };
      }
      const shuffleBtn = $('#spAlbumShuffle');
      if (shuffleBtn) {
        shuffleBtn.onclick = () => {
          if (!tracks.length) return;
          if (!State.shuffle) { State.shuffle = true; updateShuffleUI(); }
          const randomIdx = Math.floor(Math.random() * tracks.length);
          playTrack(tracks[randomIdx], tracks);
        };
      }

      if (State._pendingAutoPlay && State._pendingAutoPlay.albumId === albumId) {
        State._pendingAutoPlay = null;
        if (tracks.length) {
          setTimeout(() => playTrack(tracks[0], tracks), 200);
        }
      }
    } catch (e) {
      if (tracksEl) tracksEl.innerHTML = `<div class="sp-empty"><p>Gagal memuat album: ${esc(e.message)}</p></div>`;
    }
  }

  /* ═══════════════════════════════════════════════
     VIEW: ARTIST
     ═══════════════════════════════════════════════ */
  async function showArtist(artistId) {
    showView('artist');
    updateSidebarActive('');
    State.currentView = 'artist';
    State.currentParam = artistId;
    State._pendingAutoPlay = null;

    const tracksEl = $('#spArtistTracks');
    if (tracksEl) tracksEl.innerHTML = '<div class="sp-skeleton sp-skeleton-row"></div>'.repeat(3);

    try {
      const [artistRes, albumsRes] = await Promise.all([
        itunesLookup(artistId).catch(() => []),
        itunesLookup(artistId, 'album').catch(() => [])
      ]);

      const artistInfo = artistRes.find(r => r.wrapperType === 'artist') || artistRes[0];
      const artist = normalizeArtist(artistInfo);
      if (!artist) throw new Error('Artis tidak ditemukan');

      recordRecentArtist(artist);

      const searchRes = await itunesSearch(artist.name, 'song', 20).catch(() => []);
      const tracks = searchRes.map(normalizeTrack).filter(t =>
        t && t.artist.toLowerCase().includes(artist.name.toLowerCase())
      );

      const albums = albumsRes.filter(r => r.wrapperType === 'collection').map(normalizeAlbum).filter(Boolean);

      const imgEl = $('#spArtistImage');
      if (imgEl) {
        imgEl.innerHTML = artist.artwork
          ? `<img src="${esc(artist.artwork)}" alt="${esc(artist.name)}">`
          : `<div style="width:100%;height:100%;background:linear-gradient(135deg,#450af5,#c4efd9);display:flex;align-items:center;justify-content:center;font-size:4rem;color:#fff"><i class="fas fa-user"></i></div>`;
        if (artist.artwork) {
          const img = imgEl.querySelector('img');
          attachImgFallback(img, 'fa-user');
        }
      }
      $('#spArtistName').textContent = artist.name;
      $('#spArtistFollowers').innerHTML = `<span>${artist.genre || 'Artist'}</span>`;

      State.currentTracks = tracks;
      renderTrackList(tracksEl, tracks.slice(0, 10));
      renderCardGrid($('#spArtistAlbums'), albums.slice(0, 12), 'album');

      const relatedEl = $('#spArtistRelated');
      if (relatedEl && artist.genre) {
        const relatedRes = await itunesSearch(artist.genre + ' artist', 'musicArtist', 6).catch(() => []);
        const related = relatedRes.map(normalizeArtist).filter(a => a && a.id !== artist.id);
        renderCardGrid(relatedEl, related, 'artist');
      } else if (relatedEl) {
        relatedEl.innerHTML = '';
      }
    } catch (e) {
      if (tracksEl) tracksEl.innerHTML = `<div class="sp-empty"><p>Gagal memuat artis: ${esc(e.message)}</p></div>`;
    }
  }

  /* ═══════════════════════════════════════════════
     VIEW: PLAYLIST
     ═══════════════════════════════════════════════ */
  async function showPlaylist(playlistId) {
    showView('playlist');
    updateSidebarActive('');
    State.currentView = 'playlist';
    State.currentParam = playlistId;

    const pl = getAllPlaylists().find(p => p.id === playlistId);
    if (!pl) {
      $('#spPlaylistTitle').textContent = 'Playlist tidak ditemukan';
      $('#spPlaylistTracks').innerHTML = '';
      return;
    }

    const tracksEl = $('#spPlaylistTracks');
    if (tracksEl) tracksEl.innerHTML = '<div class="sp-skeleton sp-skeleton-row"></div>'.repeat(5);

    try {
      let tracks = [];

      if (pl.custom) {
        tracks = (pl.tracks || []).filter(t => t && t.id);
      } else {
        const results = await itunesSearch(pl.query, 'song', 20);
        tracks = results.map(normalizeTrack).filter(Boolean);
      }

      const coverEl = $('#spPlaylistCover');
      if (coverEl) {
        if (pl.custom) {
          coverEl.innerHTML = `<div style="width:100%;height:100%;background:linear-gradient(135deg,#1db954,#0e5c2b);display:flex;align-items:center;justify-content:center;font-size:4rem;color:#fff"><i class="fas ${pl.icon || 'fa-star'}"></i></div>`;
        } else {
          coverEl.innerHTML = `<div style="width:100%;height:100%;background:linear-gradient(135deg,#450af5,#c4efd9);display:flex;align-items:center;justify-content:center;font-size:4rem;color:#fff"><i class="fas ${pl.icon || 'fa-music'}"></i></div>`;
        }
      }
      $('#spPlaylistTitle').textContent = pl.name;
      const descEl = $('#spPlaylistDesc');
      if (descEl) descEl.textContent = pl.description || (pl.custom ? 'Playlist kustom' : `Katalog: ${pl.query}`);
      const metaEl = $('#spPlaylistMeta');
      if (metaEl) metaEl.innerHTML = `<span>${tracks.length} lagu</span>`;

      State.currentTracks = tracks;
      renderTrackList(tracksEl, tracks);

      const playBtn = $('#spPlaylistPlay');
      if (playBtn) playBtn.onclick = () => { if (tracks.length) playTrack(tracks[0], tracks); };

      const shuffleBtn = $('#spPlaylistShuffle');
      if (shuffleBtn) shuffleBtn.onclick = () => {
        if (!tracks.length) return;
        if (!State.shuffle) { State.shuffle = true; updateShuffleUI(); }
        playTrack(tracks[Math.floor(Math.random() * tracks.length)], tracks);
      };

      const editBtn = $('#spPlaylistEdit');
      if (editBtn) {
        if (pl.custom) {
          editBtn.onclick = () => {
            const newName = prompt('Nama playlist baru:', pl.name);
            if (newName && newName.trim()) {
              pl.name = newName.trim();
              LS.set(KEYS.customPlaylists, State.customPlaylists);
              showPlaylist(playlistId);
              renderSidebarPlaylists();
              toast('Playlist diubah', 'success');
            }
          };
        } else {
          editBtn.onclick = () => toast('Playlist preset tidak bisa diedit', 'info');
        }
      }

      const deleteBtn = $('#spPlaylistDelete');
      if (deleteBtn) {
        if (pl.custom) {
          deleteBtn.onclick = () => {
            if (confirm(`Hapus playlist "${pl.name}"?`)) {
              deletePlaylist(playlistId);
              renderSidebarPlaylists();
              toast('Playlist dihapus', 'success');
              location.hash = '#/library';
            }
          };
        } else {
          deleteBtn.onclick = () => toast('Playlist preset tidak bisa dihapus', 'info');
        }
      }

      if (State._pendingAutoPlay && State._pendingAutoPlay.playlistId === playlistId) {
        State._pendingAutoPlay = null;
        if (tracks.length) {
          setTimeout(() => playTrack(tracks[0], tracks), 200);
        }
      }
    } catch (e) {
      if (tracksEl) tracksEl.innerHTML = `<div class="sp-empty"><p>Gagal memuat playlist: ${esc(e.message)}</p></div>`;
    }
  }

  /* ═══════════════════════════════════════════════
     VIEW: LIBRARY
     ═══════════════════════════════════════════════ */
  function showLibrary() {
    showView('library');
    updateSidebarActive('library');
    State.currentView = 'library';
    State.currentParam = null;
    State._pendingAutoPlay = null;
    State.currentTracks = [];

    const tabs = $$('#spLibraryTabs .sp-tab');
    tabs.forEach(t => {
      t.classList.toggle('active', t.dataset.tab === State.libraryTab);
      t.setAttribute('aria-selected', t.dataset.tab === State.libraryTab);
    });

    ['playlist', 'album', 'artist', 'liked'].forEach(name => {
      const panel = document.getElementById('spLibraryPanel' + name.charAt(0).toUpperCase() + name.slice(1));
      if (panel) panel.hidden = name !== State.libraryTab;
    });

    if (State.libraryTab === 'playlist') renderLibraryPlaylists();
    else if (State.libraryTab === 'album') renderLibraryAlbums();
    else if (State.libraryTab === 'artist') renderLibraryArtists();
    else if (State.libraryTab === 'liked') renderLibraryLiked();
  }

  function renderLibraryPlaylists() {
    renderCardGrid($('#spLibraryPlaylists'), getAllPlaylists(), 'playlist', $('#spLibraryPlaylistsEmpty'));
  }
  function renderLibraryAlbums() {
    renderCardGrid($('#spLibraryAlbums'), State.recentAlbums, 'album', $('#spLibraryAlbumsEmpty'));
  }
  function renderLibraryArtists() {
    renderCardGrid($('#spLibraryArtists'), State.recentArtists, 'artist', $('#spLibraryArtistsEmpty'));
  }
  function renderLibraryLiked() {
    const tracks = State.likedTracks.filter(t => State.likedIds.has(t.id));
    State.currentTracks = tracks;
    renderTrackList($('#spLibraryLiked'), tracks, $('#spLibraryLikedEmpty'));
  }

  /* ═══════════════════════════════════════════════
     VIEW: LIKED
     ═══════════════════════════════════════════════ */
  function showLiked() {
    showView('liked');
    updateSidebarActive('liked');
    State.currentView = 'liked';
    State.currentParam = null;
    State._pendingAutoPlay = null;

    const tracks = State.likedTracks.filter(t => State.likedIds.has(t.id));
    State.currentTracks = tracks;

    const countEl = $('#spLikedCount');
    if (countEl) countEl.textContent = `${tracks.length} lagu`;

    renderTrackList($('#spLikedTracks'), tracks, $('#spLikedEmpty'));

    const playAll = $('#spLikedPlayAll');
    if (playAll) playAll.onclick = () => { if (tracks.length) playTrack(tracks[0], tracks); };

    const shuffleBtn = $('#spLikedShuffle');
    if (shuffleBtn) shuffleBtn.onclick = () => {
      if (!tracks.length) return;
      if (!State.shuffle) { State.shuffle = true; updateShuffleUI(); }
      playTrack(tracks[Math.floor(Math.random() * tracks.length)], tracks);
    };
  }

  /* ═══════════════════════════════════════════════
     VIEW: RECENT
     ═══════════════════════════════════════════════ */
  function showRecent() {
    showView('recent');
    updateSidebarActive('recent');
    State.currentView = 'recent';
    State.currentParam = null;
    State._pendingAutoPlay = null;

    const tracks = State.recentTracks || [];
    State.currentTracks = tracks;

    const countEl = $('#spRecentCount');
    if (countEl) countEl.textContent = `${tracks.length} lagu`;

    renderTrackList($('#spRecentTracks'), tracks, $('#spRecentEmpty'));

    const playAll = $('#spRecentPlayAll');
    if (playAll) playAll.onclick = () => { if (tracks.length) playTrack(tracks[0], tracks); };
  }

  /* ═══════════════════════════════════════════════
     VIEW: PROFILE
     ═══════════════════════════════════════════════ */
  function syncSidebarAvatar() {
    const avatarSidebar = $('#spUserAvatar');
    if (!avatarSidebar) return;
    if (State.profile.avatar) {
      avatarSidebar.innerHTML = `<img src="${esc(State.profile.avatar)}" alt="">`;
      const img = avatarSidebar.querySelector('img');
      if (img) attachImgFallback(img, 'fa-user');
    } else {
      avatarSidebar.innerHTML = '<i class="fas fa-user"></i>';
    }
  }

  function showProfile() {
    showView('profile');
    updateSidebarActive('');
    State.currentView = 'profile';
    State.currentParam = null;
    State._pendingAutoPlay = null;
    State.currentTracks = [];

    const p = State.profile;

    const avatarEl = $('#spProfileAvatar');
    if (avatarEl) {
      avatarEl.innerHTML = p.avatar
        ? `<img src="${esc(p.avatar)}" alt="">`
        : `<i class="fas fa-user"></i>`;
      if (p.avatar) {
        const img = avatarEl.querySelector('img');
        attachImgFallback(img, 'fa-user');
      }
    }
    $('#spProfileName').textContent = p.name || 'Pengguna';
    $('#spProfileEmail').textContent = p.email || '-';
    $('#spProfileType').textContent = p.type || 'Free';

    $('#spProfileStatLikes').textContent = State.likedIds.size;
    $('#spProfileStatPlaylists').textContent = State.customPlaylists.length;
    const hours = Math.floor(State.listenSeconds / 3600);
    $('#spProfileStatHours').textContent = hours;

    const actEl = $('#spProfileActivity');
    if (actEl) {
      const activities = [];
      if (State.recentTracks.length) activities.push(`Terakhir memutar: <strong>${esc(State.recentTracks[0].name)}</strong>`);
      if (State.likedTracks.length) activities.push(`Menyukai ${State.likedTracks.length} lagu`);
      if (State.customPlaylists.length) activities.push(`Membuat ${State.customPlaylists.length} playlist kustom`);
      if (State.searchHistory.length) activities.push(`Pencarian terakhir: ${esc(State.searchHistory[0])}`);
      if (!activities.length) activities.push('Belum ada aktivitas');
      actEl.innerHTML = activities.map(a => `<div class="sp-profile-activity-item">${a}</div>`).join('');
    }

    syncSidebarAvatar();

    const editBtn = $('#spProfileEdit');
    if (editBtn) editBtn.onclick = openEditProfileModal;
    const logoutBtn = $('#spProfileLogout');
    if (logoutBtn) logoutBtn.onclick = () => {
      if (confirm('Yakin ingin logout? Data lokal akan dihapus.')) handleLogout();
    };
  }

  function handleLogout() {
    Object.values(KEYS).forEach(k => LS.del(k));
    toast('Berhasil logout. Memuat ulang...', 'success');
    setTimeout(() => location.reload(), 800);
  }

  /* ═══════════════════════════════════════════════
     MODALS
     ═══════════════════════════════════════════════ */
  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.hidden = false;
  }
  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }

  function openSettings() {
    const s = State.settings;
    const qRadio = document.querySelector(`input[name="setQuality"][value="${s.quality}"]`);
    if (qRadio) qRadio.checked = true;
    const cf = $('#setCrossfade'); if (cf) cf.checked = s.crossfade;
    const gp = $('#setGapless'); if (gp) gp.checked = s.gapless;
    const ap = $('#setAutoplay'); if (ap) ap.checked = s.autoplay;
    const nf = $('#setNotif'); if (nf) nf.checked = s.notif;
    const bs = $('#eqBass'); if (bs) bs.value = s.bass;
    const md = $('#eqMid'); if (md) md.value = s.mid;
    const tr = $('#eqTreble'); if (tr) tr.value = s.treble;
    openModal('settingsModal');
  }

  function saveSettings() {
    LS.set(KEYS.settings, State.settings);
  }

  function openCreatePlaylistModal(pendingTrackId = null) {
    State.pendingTrackForPlaylist = pendingTrackId;
    $('#playlistNameInput').value = '';
    $('#playlistDescInput').value = '';
    openModal('createPlaylistModal');
    setTimeout(() => { try { $('#playlistNameInput').focus(); } catch {} }, 100);
  }

  function openAddToPlaylistModal(trackId) {
    State.contextMenuTrackId = trackId;
    const modal = $('#addToPlaylistModal');
    if (!modal) return;
    const list = $('#addToPlaylistList');
    if (!list) return;

    list.innerHTML = '';
    const customPlaylists = State.customPlaylists;

    if (!customPlaylists.length) {
      list.innerHTML = '<div class="sp-empty" style="padding:20px"><p style="margin:0">Belum ada playlist. Klik "Buat Playlist Baru" di bawah.</p></div>';
    } else {
      customPlaylists.forEach(pl => {
        const row = cloneTemplate('playlistPickerRowTemplate');
        if (!row) return;
        row.dataset.playlistId = pl.id;
        row.dataset.trackId = trackId;
        row.setAttribute('aria-label', `Tambah ke ${pl.name}`);
        const nameEl = row.querySelector('.sp-playlist-picker-name');
        if (nameEl) nameEl.textContent = pl.name;
        row.onclick = () => {
          const added = addToPlaylist(trackId, pl.id);
          if (added) {
            toast(`Ditambahkan ke "${pl.name}"`, 'success');
            closeModal('addToPlaylistModal');
            if (State.currentView === 'playlist' && State.currentParam === pl.id) showPlaylist(pl.id);
          } else {
            toast('Sudah ada di playlist', 'info');
          }
        };
        list.appendChild(row);
      });
    }

    openModal('addToPlaylistModal');
  }

  function openEditProfileModal() {
    const p = State.profile;
    $('#editNameInput').value = p.name || '';
    $('#editEmailInput').value = p.email || '';
    openModal('editProfileModal');
    setTimeout(() => { try { $('#editNameInput').focus(); } catch {} }, 100);
  }

  /* ═══════════════════════════════════════════════
     CONTEXT MENU
     ═══════════════════════════════════════════════ */
  function showContextMenu(x, y, trackId) {
    const menu = $('#spContextMenu');
    if (!menu) return;
    const track = State.trackCache.get(trackId);
    if (!track) return;

    State.contextMenuTrackId = trackId;
    const isLiked = State.likedIds.has(trackId);
    const isInCustomPlaylist = State.currentView === 'playlist' &&
      State.customPlaylists.some(p => p.id === State.currentParam && Array.isArray(p.tracks) && p.tracks.some(t => t.id === trackId));

    menu.innerHTML = `
      <button type="button" data-ctx-action="play"><i class="fas fa-play"></i> Putar</button>
      <button type="button" data-ctx-action="queue"><i class="fas fa-list"></i> Tambah ke Antrian</button>
      <button type="button" data-ctx-action="playlist"><i class="fas fa-plus"></i> Tambah ke Playlist</button>
      <button type="button" data-ctx-action="like"><i class="${isLiked ? 'fas' : 'far'} fa-heart"></i> ${isLiked ? 'Hapus dari Disukai' : 'Tambah ke Disukai'}</button>
      <hr />
      ${track.albumId ? `<button type="button" data-ctx-action="album"><i class="fas fa-compact-disc"></i> Buka Album</button>` : ''}
      ${track.artistId ? `<button type="button" data-ctx-action="artist"><i class="fas fa-user"></i> Buka Artis</button>` : ''}
      <button type="button" data-ctx-action="copy-link"><i class="fas fa-link"></i> Salin Link</button>
      ${isInCustomPlaylist ? `<hr /><button type="button" data-ctx-action="remove-from-playlist"><i class="fas fa-trash"></i> Hapus dari Playlist</button>` : ''}
    `;

    menu.hidden = false;
    const rect = menu.getBoundingClientRect();
    const menuWidth = rect.width || 240;
    const menuHeight = rect.height || 300;
    const left = Math.min(x, window.innerWidth - menuWidth - 8);
    const top = Math.min(y, window.innerHeight - menuHeight - 8);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';

    menu.querySelectorAll('[data-ctx-action]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleContextAction(btn.dataset.ctxAction, trackId);
        hideContextMenu();
      });
    });
  }

  function hideContextMenu() {
    const menu = $('#spContextMenu');
    if (menu) { menu.hidden = true; menu.innerHTML = ''; }
    State.contextMenuTrackId = null;
  }

  function handleContextAction(action, trackId) {
    const track = State.trackCache.get(trackId);
    if (!track) return;

    switch (action) {
      case 'play': {
        const ctx = resolveTrackContext(trackId, null);
        playTrack(track, ctx);
        break;
      }
      case 'queue':
        State.queue.push(track);
        toast('Ditambah ke Antrian', 'success');
        renderQueueIfOpen();
        break;
      case 'playlist':
        openAddToPlaylistModal(trackId);
        break;
      case 'like':
        toggleLike(trackId, track);
        break;
      case 'album':
        if (track.albumId) location.hash = '#/album/' + encodeURIComponent(track.albumId);
        break;
      case 'artist':
        if (track.artistId) location.hash = '#/artist/' + encodeURIComponent(track.artistId);
        break;
      case 'copy-link':
        copyToClipboard(track.uri || track.name).then(ok => {
          toast(ok ? 'Link disalin' : 'Gagal menyalin link', ok ? 'success' : 'error');
        });
        break;
      case 'remove-from-playlist':
        if (State.currentView === 'playlist') {
          const removed = removeFromPlaylist(trackId, State.currentParam);
          if (removed) {
            toast('Dihapus dari playlist', 'success');
            showPlaylist(State.currentParam);
          } else {
            toast('Gagal menghapus', 'error');
          }
        }
        break;
    }
  }

  /* ═══════════════════════════════════════════════
     QUEUE
     ═══════════════════════════════════════════════ */
  function renderQueueIfOpen() {
    const dr = $('#spQueueDrawer');
    if (dr && !dr.hidden) renderQueue();
  }

  function renderQueue() {
    const body = $('#spQueueBody');
    if (!body) return;

    const countEl = $('#spQueueCount');
    if (countEl) countEl.textContent = State.queue.length;

    if (!State.queue.length) {
      body.innerHTML = '<div class="sp-drawer-empty">Antrian kosong</div>';
      return;
    }

    body.innerHTML = '';

    const cur = State.currentTrack;
    if (cur) {
      const header = document.createElement('div');
      header.style.cssText = 'font-size:0.7rem;color:#888;text-transform:uppercase;letter-spacing:1px;padding:8px 4px';
      header.textContent = 'Sedang Diputar';
      body.appendChild(header);

      const row = fillTrackRow(cur, 0);
      if (row) {
        row.style.gridTemplateColumns = '44px 1fr';
        ['sp-track-num', 'sp-track-album', 'sp-track-dur', 'sp-track-actions'].forEach(cls => {
          const el = row.querySelector('.' + cls);
          if (el) el.style.display = 'none';
        });
        body.appendChild(row);
      }
    }

    const upcoming = State.queue.filter((_, i) => i !== State.queueIndex);
    if (upcoming.length) {
      const header = document.createElement('div');
      header.style.cssText = 'font-size:0.7rem;color:#888;text-transform:uppercase;letter-spacing:1px;padding:16px 4px 8px';
      header.textContent = `Berikutnya (${upcoming.length})`;
      body.appendChild(header);

      upcoming.forEach((t, i) => {
        const row = fillTrackRow(t, i);
        if (row) {
          row.style.gridTemplateColumns = '44px 1fr';
          ['sp-track-num', 'sp-track-album', 'sp-track-dur', 'sp-track-actions'].forEach(cls => {
            const el = row.querySelector('.' + cls);
            if (el) el.style.display = 'none';
          });
          body.appendChild(row);
        }
      });
    }
  }

  /* ═══════════════════════════════════════════════
     SIDEBAR PLAYLIST
     ═══════════════════════════════════════════════ */
  function renderSidebarPlaylists() {
    const list = $('#spPlaylistList');
    if (!list) return;
    const all = getAllPlaylists();
    if (!all.length) {
      list.innerHTML = `<div class="sp-sidebar-empty"><i class="fas fa-music"></i><p>Belum ada playlist</p></div>`;
      return;
    }
    list.innerHTML = all.map(p => `
      <a href="#/playlist/${encodeURIComponent(p.id)}" class="sp-playlist-item ${State.currentView === 'playlist' && State.currentParam === p.id ? 'active' : ''}" data-route="playlist/${encodeURIComponent(p.id)}">
        <div class="sp-playlist-cover"><i class="fas ${p.icon || 'fa-music'}"></i></div>
        <div class="sp-playlist-name">${esc(p.name)}</div>
      </a>
    `).join('');
  }

  /* ═══════════════════════════════════════════════
     NAVIGATION
     ═══════════════════════════════════════════════ */
  async function navigate() {
    const hash = (location.hash || '#/home').replace(/^#\/?/, '') || 'home';
    const [route, ...rest] = hash.split('/');
    const param = decodeURIComponent(rest.join('/'));

    switch (route) {
      case 'home': await showHome(); break;
      case 'search': await showSearch(param); break;
      case 'library': showLibrary(); break;
      case 'liked': showLiked(); break;
      case 'recent': showRecent(); break;
      case 'album': await showAlbum(param); break;
      case 'artist': await showArtist(param); break;
      case 'playlist': await showPlaylist(param); break;
      case 'profile': showProfile(); break;
      default: await showHome();
    }

    renderSidebarPlaylists();

    const si = $('#spSearchInput');
    const clearBtn = $('#spSearchClear');
    if (si) {
      if (route === 'search' && param) si.value = param;
      if (clearBtn) clearBtn.hidden = !si.value;
    }
  }

  /* ═══════════════════════════════════════════════
     CONTEXT RESOLVER
     ═══════════════════════════════════════════════ */
  function resolveTrackContext(trackId, sourceEl) {
    if (sourceEl) {
      if (sourceEl.closest('#spQueueDrawer')) {
        return State.queue.slice();
      }

      const tl = sourceEl.closest('.sp-tracklist');
      if (tl) {
        const rows = $$('.sp-track', tl);
        const ctx = rows
          .map(r => State.trackCache.get(r.dataset.trackId))
          .filter(Boolean);
        if (ctx.length) return ctx;
      }

      const grid = sourceEl.closest('.sp-card-grid');
      if (grid) {
        const cards = $$('.sp-card[data-action="play"]', grid);
        const ctx = cards
          .map(c => State.trackCache.get(c.dataset.trackId))
          .filter(Boolean);
        if (ctx.length) return ctx;
      }
    }

    if (State.currentTracks.length && State.currentTracks.some(t => t.id === trackId)) {
      return State.currentTracks.slice();
    }
    const track = State.trackCache.get(trackId);
    return track ? [track] : State.currentTracks.slice();
  }

  /* ═══════════════════════════════════════════════
     GLOBAL CLICK HANDLER
     ═══════════════════════════════════════════════ */
  function handleGlobalClick(e) {
    if (!e.target.closest('.sp-context-menu')) {
      hideContextMenu();
    }

    if (!e.target.closest('.sp-now-popover') &&
        !e.target.closest('#spNowSleepTimer') &&
        !e.target.closest('#spNowDevice') &&
        !e.target.closest('#spNowMore')) {
      closeAllPopovers();
    }

    const cardPlay = e.target.closest('.sp-card-play');
    if (cardPlay) {
      e.stopPropagation();
      const card = cardPlay.closest('.sp-card');
      if (!card) return;
      const albumId = card.dataset.albumId;
      const playlistId = card.dataset.playlistId;
      const trackId = card.dataset.trackId;

      if (trackId) {
        const track = State.trackCache.get(trackId);
        if (track) {
          const ctx = resolveTrackContext(trackId, card);
          playTrack(track, ctx);
        }
        return;
      }
      if (albumId) {
        State._pendingAutoPlay = { albumId };
        location.hash = '#/album/' + encodeURIComponent(albumId);
        return;
      }
      if (playlistId) {
        State._pendingAutoPlay = { playlistId };
        location.hash = '#/playlist/' + encodeURIComponent(playlistId);
        return;
      }
      return;
    }

    const route = e.target.closest('[data-route]');
    if (route) {
      e.preventDefault();
      const r = route.dataset.route;
      if (r && !r.startsWith('#')) location.hash = '#/' + r;
      else if (r) location.hash = r;
      $('#spSidebar')?.classList.remove('open');
      return;
    }

    const searchChip = e.target.closest('[data-search]');
    if (searchChip) {
      const q = searchChip.dataset.search;
      location.hash = '#/search/' + encodeURIComponent(q);
      const si = $('#spSearchInput');
      if (si) si.value = q;
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      const trackId = actionEl.dataset.trackId || actionEl.closest('[data-track-id]')?.dataset.trackId;
      const albumId = actionEl.dataset.albumId || actionEl.closest('[data-album-id]')?.dataset.albumId;
      const artistId = actionEl.dataset.artistId || actionEl.closest('[data-artist-id]')?.dataset.artistId;
      const playlistId = actionEl.dataset.playlistId || actionEl.closest('[data-playlist-id]')?.dataset.playlistId;

      switch (action) {
        case 'play': {
          if (trackId) {
            const track = State.trackCache.get(trackId);
            if (track) {
              const ctx = resolveTrackContext(trackId, actionEl);
              playTrack(track, ctx);
            }
          }
          break;
        }
        case 'like':
          if (trackId) {
            const track = State.trackCache.get(trackId);
            toggleLike(trackId, track);
          }
          break;
        case 'open-album':
          if (albumId) location.hash = '#/album/' + encodeURIComponent(albumId);
          break;
        case 'open-artist':
          if (artistId) location.hash = '#/artist/' + encodeURIComponent(artistId);
          break;
        case 'open-playlist':
          if (playlistId) location.hash = '#/playlist/' + encodeURIComponent(playlistId);
          break;
        case 'back':
          history.back();
          break;
      }
      return;
    }

    const row = e.target.closest('.sp-track');
    if (row && !e.target.closest('.sp-track-actions')) {
      const trackId = row.dataset.trackId;
      if (trackId) {
        const track = State.trackCache.get(trackId);
        if (track) {
          const ctx = resolveTrackContext(trackId, row);
          playTrack(track, ctx);
        }
      }
      return;
    }
  }

  /* ═══════════════════════════════════════════════
     RANGE INTERACTION
     ═══════════════════════════════════════════════ */
  function bindRangeInteraction(el, onPct) {
    if (!el) return;
    const calc = (clientX) => {
      const rect = el.getBoundingClientRect();
      if (!rect.width) return 0;
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };
    let dragging = false;
    const move = (e) => {
      if (!dragging) return;
      const cx = e.touches ? e.touches[0].clientX : e.clientX;
      onPct(calc(cx));
    };
    const up = () => { dragging = false; };

    el.addEventListener('mousedown', (e) => { dragging = true; onPct(calc(e.clientX)); });
    el.addEventListener('touchstart', (e) => { dragging = true; onPct(calc(e.touches[0].clientX)); }, { passive: true });
    document.addEventListener('mousemove', move);
    document.addEventListener('touchmove', move, { passive: true });
    document.addEventListener('mouseup', up);
    document.addEventListener('touchend', up);
  }

  function bindRangeKeyboard(el, onDelta) {
    if (!el) return;
    el.addEventListener('keydown', (e) => {
      let delta = 0;
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = 1;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -1;
      else if (e.key === 'Home') delta = 'min';
      else if (e.key === 'End') delta = 'max';
      else if (e.key === 'PageUp') delta = 5;
      else if (e.key === 'PageDown') delta = -5;
      else return;
      e.preventDefault();
      onDelta(delta);
    });
  }

  /* ═══════════════════════════════════════════════
     EVENT BINDING
     ═══════════════════════════════════════════════ */
  function bindEvents() {
    document.addEventListener('click', handleGlobalClick);

    document.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.sp-track');
      if (!row) return;
      e.preventDefault();
      const trackId = row.dataset.trackId;
      if (!trackId) return;
      showContextMenu(e.clientX, e.clientY, trackId);
    });

    /* ─── PLAYER BAR ─── */
    $('#spPlayPause')?.addEventListener('click', togglePlay);
    $('#spNext')?.addEventListener('click', playNext);
    $('#spPrev')?.addEventListener('click', playPrev);
    $('#spShuffle')?.addEventListener('click', toggleShuffle);
    $('#spRepeat')?.addEventListener('click', cycleRepeat);
    $('#spLikeBtn')?.addEventListener('click', () => {
      if (State.currentTrack) toggleLike(State.currentTrack.id, State.currentTrack);
    });
    $('#spVolumeBtn')?.addEventListener('click', toggleMute);

    $('#spQueueBtn')?.addEventListener('click', () => {
      const dr = $('#spQueueDrawer');
      if (!dr) return;
      dr.hidden = !dr.hidden;
      $('#spQueueBtn')?.setAttribute('aria-expanded', dr.hidden ? 'false' : 'true');
      if (!dr.hidden) renderQueue();
    });
    $('#spQueueClose')?.addEventListener('click', () => {
      const dr = $('#spQueueDrawer');
      if (dr) dr.hidden = true;
      $('#spQueueBtn')?.setAttribute('aria-expanded', 'false');
      $('#spNowQueue')?.setAttribute('aria-expanded', 'false');
    });

    $('#spLyricsBtn')?.addEventListener('click', () => {
      if (!State.currentTrack) { toast('Belum ada lagu diputar', 'info'); return; }
      const fs = $('#spNowFullscreen');
      if (fs) {
        fs.hidden = false;
        setTimeout(() => syncLyrics(), 300);
      }
    });

    $('#spDeviceBtn')?.addEventListener('click', () => {
      toast('Audio via HTML5 + YouTube proxy', 'info');
    });

    $('#spFullscreen')?.addEventListener('click', () => {
      if (!State.currentTrack) { toast('Belum ada lagu diputar', 'info'); return; }
      const fs = $('#spNowFullscreen');
      if (fs) {
        fs.hidden = false;
        updateFullscreenUI();
      }
    });

    $('#spNowCover')?.addEventListener('click', () => {
      if (!State.currentTrack) return;
      const fs = $('#spNowFullscreen');
      if (fs) {
        fs.hidden = false;
        updateFullscreenUI();
      }
    });

    $('#spNowClose')?.addEventListener('click', () => {
      const fs = $('#spNowFullscreen');
      if (fs) fs.hidden = true;
      closeAllPopovers();
    });

    $('#spBack')?.addEventListener('click', () => history.back());
    $('#spForward')?.addEventListener('click', () => history.forward());
    $('#spMobileMenu')?.addEventListener('click', () => $('#spSidebar')?.classList.toggle('open'));

    const searchInput = $('#spSearchInput');
    const clearBtn = $('#spSearchClear');
    const debouncedSearch = debounce((q) => {
      if (q) location.hash = '#/search/' + encodeURIComponent(q);
      else location.hash = '#/search';
    }, 400);

    searchInput?.addEventListener('input', (e) => {
      const v = e.target.value.trim();
      if (clearBtn) clearBtn.hidden = !v;
      debouncedSearch(v);
    });

    clearBtn?.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      clearBtn.hidden = true;
      location.hash = '#/search';
    });

    $('#spSearchCloseBtn')?.addEventListener('click', () => {
      location.hash = '#/home';
    });

    $('#spSearchFilters')?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-filter]');
      if (!chip) return;
      State.searchFilter = chip.dataset.filter;
      $$('#spSearchFilters .sp-chip').forEach(c => {
        c.classList.toggle('active', c.dataset.filter === State.searchFilter);
        c.setAttribute('aria-selected', c.dataset.filter === State.searchFilter ? 'true' : 'false');
      });
      if (State.currentView === 'search') renderSearchFiltered();
    });

    $('#spSearchHistory')?.addEventListener('click', (e) => {
      if (e.target.closest('#spClearHistory')) {
        clearSearchHistory();
        toast('Riwayat pencarian dihapus', 'success');
        showSearch(State.currentParam);
      }
    });

    $('#spLibraryTabs')?.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-tab]');
      if (!tab) return;
      State.libraryTab = tab.dataset.tab;
      showLibrary();
    });

    $('#spCreatePlaylist')?.addEventListener('click', () => openCreatePlaylistModal());
    $('#spUserChip')?.addEventListener('click', () => { location.hash = '#/profile'; });

    $('#settingsClose')?.addEventListener('click', () => closeModal('settingsModal'));
    $('#settingsBackdrop')?.addEventListener('click', () => closeModal('settingsModal'));
    $('#settingsLogout')?.addEventListener('click', () => {
      closeModal('settingsModal');
      if (confirm('Yakin ingin logout?')) handleLogout();
    });

    document.querySelectorAll('input[name="setQuality"]').forEach(r => {
      r.addEventListener('change', (e) => {
        if (e.target.checked) {
          State.settings.quality = e.target.value;
          saveSettings();
          toast('Kualitas audio: ' + e.target.value, 'success');
        }
      });
    });

    $('#setCrossfade')?.addEventListener('change', (e) => {
      State.settings.crossfade = e.target.checked;
      saveSettings();
    });
    $('#setGapless')?.addEventListener('change', (e) => {
      State.settings.gapless = e.target.checked;
      saveSettings();
    });
    $('#setAutoplay')?.addEventListener('change', (e) => {
      State.settings.autoplay = e.target.checked;
      saveSettings();
    });
    $('#setNotif')?.addEventListener('change', async (e) => {
      if (e.target.checked) {
        const ok = await requestNotifPermission();
        if (!ok) {
          e.target.checked = false;
          State.settings.notif = false;
          saveSettings();
          return;
        }
      }
      State.settings.notif = e.target.checked;
      saveSettings();
      toast(State.settings.notif ? 'Notifikasi aktif' : 'Notifikasi nonaktif', 'success');
    });

    $('#eqBass')?.addEventListener('input', (e) => {
      State.settings.bass = parseInt(e.target.value, 10);
      saveSettings();
    });
    $('#eqMid')?.addEventListener('input', (e) => {
      State.settings.mid = parseInt(e.target.value, 10);
      saveSettings();
    });
    $('#eqTreble')?.addEventListener('input', (e) => {
      State.settings.treble = parseInt(e.target.value, 10);
      saveSettings();
    });

    $('#createPlaylistClose')?.addEventListener('click', () => closeModal('createPlaylistModal'));
    $('#createPlaylistBackdrop')?.addEventListener('click', () => closeModal('createPlaylistModal'));
    $('#playlistCreateCancel')?.addEventListener('click', () => closeModal('createPlaylistModal'));
    $('#playlistCreateConfirm')?.addEventListener('click', () => {
      const name = $('#playlistNameInput').value.trim();
      const desc = $('#playlistDescInput').value.trim();
      if (!name) { toast('Nama playlist wajib diisi', 'error'); return; }
      const pl = createPlaylist(name, desc);
      if (pl) {
        closeModal('createPlaylistModal');
        if (State.pendingTrackForPlaylist) {
          addToPlaylist(State.pendingTrackForPlaylist, pl.id);
          State.pendingTrackForPlaylist = null;
        }
        renderSidebarPlaylists();
        toast('Playlist dibuat: ' + pl.name, 'success');
        location.hash = '#/playlist/' + encodeURIComponent(pl.id);
      }
    });

    $('#addToPlaylistClose')?.addEventListener('click', () => closeModal('addToPlaylistModal'));
    $('#addToPlaylistBackdrop')?.addEventListener('click', () => closeModal('addToPlaylistModal'));
    $('#addNewPlaylistBtn')?.addEventListener('click', () => {
      const pendingTrackId = State.contextMenuTrackId;
      closeModal('addToPlaylistModal');
      openCreatePlaylistModal(pendingTrackId);
    });

    $('#editProfileClose')?.addEventListener('click', () => closeModal('editProfileModal'));
    $('#editProfileBackdrop')?.addEventListener('click', () => closeModal('editProfileModal'));
    $('#editProfileCancel')?.addEventListener('click', () => closeModal('editProfileModal'));
    $('#editProfileSave')?.addEventListener('click', () => {
      const name = $('#editNameInput').value.trim();
      const email = $('#editEmailInput').value.trim();
      const avatarFile = $('#editAvatarInput').files[0];

      State.profile.name = name || State.profile.name;
      State.profile.email = email || State.profile.email;

      if (avatarFile) {
        const reader = new FileReader();
        reader.onload = (ev) => {
          State.profile.avatar = ev.target.result;
          LS.set(KEYS.profile, State.profile);
          closeModal('editProfileModal');
          toast('Profil diperbarui', 'success');
          syncSidebarAvatar();
          if (State.currentView === 'profile') showProfile();
        };
        reader.readAsDataURL(avatarFile);
      } else {
        LS.set(KEYS.profile, State.profile);
        closeModal('editProfileModal');
        toast('Profil diperbarui', 'success');
        syncSidebarAvatar();
        if (State.currentView === 'profile') showProfile();
      }
    });

    /* ─── RANGE INTERACTIONS ─── */
    bindRangeInteraction($('#spProgressTrack'), (pct) => {
      const dur = (isFinite(State.audio?.duration) && State.audio.duration > 0) ? State.audio.duration : State.durationSec;
      seekTo(pct * dur);
    });
    bindRangeInteraction($('#spVolumeTrack'), (pct) => {
      State.muted = false;
      LS.set(KEYS.muted, false);
      setVolume(pct);
    });
    bindRangeInteraction($('#spNowProgressTrack'), (pct) => {
      const dur = (isFinite(State.audio?.duration) && State.audio.duration > 0) ? State.audio.duration : State.durationSec;
      seekTo(pct * dur);
    });
    bindRangeInteraction($('#spNowVolumeTrack'), (pct) => {
      State.muted = false;
      LS.set(KEYS.muted, false);
      setVolume(pct);
    });

    bindRangeKeyboard($('#spProgressTrack'), (delta) => {
      const dur = State.durationSec || 0;
      if (!dur) return;
      if (delta === 'max') seekTo(dur);
      else if (delta === 'min') seekTo(0);
      else seekBy(delta * 5);
    });
    bindRangeKeyboard($('#spVolumeTrack'), (delta) => {
      if (delta === 'max') setVolume(1);
      else if (delta === 'min') setVolume(0);
      else setVolumeBy(delta * 0.05);
    });
    bindRangeKeyboard($('#spNowProgressTrack'), (delta) => {
      const dur = State.durationSec || 0;
      if (!dur) return;
      if (delta === 'max') seekTo(dur);
      else if (delta === 'min') seekTo(0);
      else seekBy(delta * 5);
    });
    bindRangeKeyboard($('#spNowVolumeTrack'), (delta) => {
      if (delta === 'max') setVolume(1);
      else if (delta === 'min') setVolume(0);
      else setVolumeBy(delta * 0.05);
    });

    /* ─── FULLSCREEN CONTROLS ─── */
    $('#spNowPlayPause')?.addEventListener('click', togglePlay);
    $('#spNowNext')?.addEventListener('click', playNext);
    $('#spNowPrev')?.addEventListener('click', playPrev);
    $('#spNowShuffle')?.addEventListener('click', toggleShuffle);
    $('#spNowRepeat')?.addEventListener('click', cycleRepeat);
    $('#spNowLike')?.addEventListener('click', () => {
      if (State.currentTrack) toggleLike(State.currentTrack.id, State.currentTrack);
    });
    $('#spNowAddPlaylist')?.addEventListener('click', () => {
      if (!State.currentTrack) { toast('Belum ada lagu', 'info'); return; }
      openAddToPlaylistModal(State.currentTrack.id);
    });
    $('#spNowVolumeBtn')?.addEventListener('click', toggleMute);
    $('#spNowLyricsToggle')?.addEventListener('click', toggleFullscreenLyrics);
    $('#spNowFullscreenToggle')?.addEventListener('click', toggleBrowserFullscreen);

    /* Header actions */
    $('#spNowSleepTimer')?.addEventListener('click', () => togglePopover('spNowSleepPopover'));
    $('#spNowShare')?.addEventListener('click', shareCurrentTrack);
    $('#spNowDevice')?.addEventListener('click', () => togglePopover('spNowDevicePopover'));
    $('#spNowQueue')?.addEventListener('click', () => {
      const dr = $('#spQueueDrawer');
      if (!dr) return;
      dr.hidden = !dr.hidden;
      $('#spNowQueue')?.setAttribute('aria-expanded', dr.hidden ? 'false' : 'true');
      if (!dr.hidden) renderQueue();
    });
    $('#spNowMore')?.addEventListener('click', () => togglePopover('spNowMorePopover'));

    $$('.sp-now-popover-item[data-sleep-min]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mins = parseInt(btn.dataset.sleepMin, 10) || 0;
        setSleepTimer(mins);
        closeAllPopovers();
      });
    });

    $$('.sp-now-popover-item[data-device]').forEach(btn => {
      btn.addEventListener('click', () => {
        toast('Audio via HTML5 + YouTube proxy', 'info');
        closeAllPopovers();
      });
    });

    $('#spNowMoreAddPlaylist')?.addEventListener('click', () => {
      closeAllPopovers();
      if (!State.currentTrack) return;
      openAddToPlaylistModal(State.currentTrack.id);
    });
    $('#spNowMoreLyrics')?.addEventListener('click', () => {
      closeAllPopovers();
      const lyrics = $('#spNowLyrics');
      if (lyrics) {
        lyrics.style.display = '';
        lyrics.hidden = false;
        lyrics.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
    $('#spNowMoreInfo')?.addEventListener('click', () => {
      closeAllPopovers();
      const t = State.currentTrack;
      if (!t) { toast('Belum ada lagu', 'info'); return; }
      const info = `${t.name} — ${t.artist}\nSumber: ${t.source || 'unknown'}\nResolver: ${t.resolver || '-'}\nVideo ID: ${t.videoId || '-'}`;
      toast(info.replace(/\n/g, ' • '), 'info');
    });

    document.addEventListener('fullscreenchange', syncBrowserFullscreenUI);

    /* ─── KEYBOARD SHORTCUTS ─── */
    document.addEventListener('keydown', (e) => {
      const tag = e.target.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable;

      if ((e.key === 'Enter' || e.key === ' ') && !inInput) {
        const row = e.target.closest('.sp-track');
        const card = e.target.closest('.sp-card');
        if (row && !e.target.closest('.sp-track-actions')) {
          e.preventDefault();
          row.click();
          return;
        }
        if (card && !e.target.closest('button')) {
          e.preventDefault();
          card.click();
          return;
        }
      }

      if (inInput && e.key !== 'Escape') return;

      switch (e.key) {
        case ' ':
          if (!inInput) { e.preventDefault(); togglePlay(); }
          break;
        case 'ArrowRight':
          if (!inInput && e.shiftKey) playNext();
          break;
        case 'ArrowLeft':
          if (!inInput && e.shiftKey) playPrev();
          break;
        case 'ArrowUp':
          if (!inInput) { e.preventDefault(); setVolumeBy(0.05); }
          break;
        case 'ArrowDown':
          if (!inInput) { e.preventDefault(); setVolumeBy(-0.05); }
          break;
        case 'm': case 'M':
          if (!inInput) toggleMute();
          break;
        case 's': case 'S':
          if (!inInput) toggleShuffle();
          break;
        case 'r': case 'R':
          if (!inInput) cycleRepeat();
          break;
        case '/':
          if (!inInput) { e.preventDefault(); searchInput?.focus(); }
          break;
        case 'l': case 'L':
          if (!inInput && State.currentTrack) toggleLike(State.currentTrack.id, State.currentTrack);
          break;
        case 'Escape':
          hideContextMenu();
          closeAllPopovers();
          closeModal('settingsModal');
          closeModal('createPlaylistModal');
          closeModal('addToPlaylistModal');
          closeModal('editProfileModal');
          const fs = $('#spNowFullscreen');
          const dr = $('#spQueueDrawer');
          if (fs) fs.hidden = true;
          if (dr) {
            dr.hidden = true;
            $('#spQueueBtn')?.setAttribute('aria-expanded', 'false');
            $('#spNowQueue')?.setAttribute('aria-expanded', 'false');
          }
          $('#spSidebar')?.classList.remove('open');
          break;
      }
    });

    window.addEventListener('hashchange', navigate);

    setInterval(() => {
      if (State.isPlaying && State.playStartTime) {
        State.listenSeconds += (Date.now() - State.playStartTime) / 1000;
        State.playStartTime = Date.now();
        LS.set(KEYS.listenTime, State.listenSeconds);
      }
    }, 30000);
  }

  /* ═══════════════════════════════════════════════
     LOAD PERSISTED STATE
     ═══════════════════════════════════════════════ */
  function loadPersistedState() {
    const v = LS.get(KEYS.volume, 0.7);
    State.volume = (typeof v === 'number' && v >= 0 && v <= 1) ? v : 0.7;

    const m = LS.get(KEYS.muted, false);
    State.muted = Boolean(m);

    const ids = LS.get(KEYS.likedIds, []);
    State.likedIds = new Set(Array.isArray(ids) ? ids : []);

    const tracks = LS.get(KEYS.likedTracks, []);
    State.likedTracks = Array.isArray(tracks) ? tracks : [];
    State.likedTracks.forEach(t => { if (t?.id) State.trackCache.set(t.id, t); });

    const recent = LS.get(KEYS.recentTracks, []);
    State.recentTracks = Array.isArray(recent) ? recent : [];
    State.recentTracks.forEach(t => { if (t?.id) State.trackCache.set(t.id, t); });

    const recentAlbums = LS.get(KEYS.recentAlbums, []);
    State.recentAlbums = Array.isArray(recentAlbums) ? recentAlbums : [];
    State.recentAlbums.forEach(a => { if (a?.id) State.albumCache.set(a.id, a); });

    const recentArtists = LS.get(KEYS.recentArtists, []);
    State.recentArtists = Array.isArray(recentArtists) ? recentArtists : [];
    State.recentArtists.forEach(a => { if (a?.id) State.artistCache.set(a.id, a); });

    const customPlaylists = LS.get(KEYS.customPlaylists, []);
    State.customPlaylists = Array.isArray(customPlaylists) ? customPlaylists : [];
    State.customPlaylists.forEach(pl => {
      if (Array.isArray(pl.tracks)) {
        pl.tracks.forEach(t => { if (t?.id) State.trackCache.set(t.id, t); });
      }
    });
    migrateCustomPlaylists();

    const history = LS.get(KEYS.searchHistory, []);
    State.searchHistory = Array.isArray(history) ? history : [];

    const settings = LS.get(KEYS.settings, null);
    if (settings && typeof settings === 'object') {
      State.settings = { ...State.settings, ...settings };
    }

    const profile = LS.get(KEYS.profile, null);
    if (profile && typeof profile === 'object') {
      State.profile = { ...State.profile, ...profile };
    }

    const listenTime = LS.get(KEYS.listenTime, 0);
    State.listenSeconds = (typeof listenTime === 'number' && listenTime >= 0) ? listenTime : 0;
  }

  /* ═══════════════════════════════════════════════
     INIT — v5.4 COMPLETE
     ═══════════════════════════════════════════════ */
  async function init() {
    if (State.initialized) return;
    State.initialized = true;

    console.log('🎵 Spotify module v5.4 — initializing...');

    try {
      /* 1. Load persisted state */
      loadPersistedState();

      /* 2. Ensure audio element (idempotent) */
      const audio = ensureAudio();
      console.log('[Spotify] Audio element ready:', {
        tag: audio.tagName,
        id: audio.id,
        preload: audio.preload,
        playsInline: audio.playsInline,
        crossOrigin: audio.crossOrigin
      });

      /* 3. Bind all events */
      bindEvents();

      /* 4. Sync initial UI state */
      audio.volume = State.muted ? 0 : State.volume;
      updateVolumeUI();
      updateShuffleUI();
      updateRepeatUI();
      updatePlayPauseUI();
      updateProgressUI();

      /* 5. Sidebar + avatar */
      renderSidebarPlaylists();
      syncSidebarAvatar();

      /* 6. Backend health pre-check (non-blocking) */
      checkBackendHealth().then(ok => {
        if (!ok) {
          console.warn('[Spotify] ⚠ Backend health check failed — playback may not work');
        } else {
          console.log('[Spotify] ✓ Backend health OK');
        }
      });

      /* 7. Load initial view from hash */
      await navigate();

      console.log('🎵 Spotify module v5.4 — READY');
    } catch (e) {
      console.error('[Spotify] Init error:', e);
    }
  }

  /* ═══════════════════════════════════════════════
     BOOTSTRAP
     ═══════════════════════════════════════════════ */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();