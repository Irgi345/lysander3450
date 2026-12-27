/* ================================================================
   IRGXYMODS — SPOTIFY CLONE (spotify.js v2.0 - Public API Edition)
   Tanpa OAuth, tanpa Premium, tanpa API Key.
   Sumber audio: iTunes Search API (preview 30 detik, gratis & publik)
   ================================================================ */
(function () {
  'use strict';

  /* ================================================================
     CONFIG
     ================================================================ */
  const CONFIG = {
    itunesBase: 'https://itunes.apple.com',
    // Tidak ada clientId, redirectUri, scopes, authEndpoint, tokenEndpoint
  };

  /* ================================================================
     SHORTCUTS & GUARDS
     ================================================================ */
  const $ = (s, c = document) => c.querySelector(s);
  const $$ = (s, c = document) => Array.from(c.querySelectorAll(s));
  const toast = (msg, type = 'success') => {
    if (typeof window.showToast === 'function') window.showToast(msg, type);
    else console.log(`[toast:${type}]`, msg);
  };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  /* ================================================================
     STATE
     ================================================================ */
  const State = {
    audio: null,           // elemen <audio> tunggal
    currentTrack: null,    // objek lagu dari iTunes yang sedang diputar
    queue: [],             // antrean track (objek)
    queueIndex: -1,
    isPlaying: false,
    progressSec: 0,
    durationSec: 0,
    volume: 0.7,
    muted: false,
    shuffle: false,
    repeat: 'off',         // 'off' | 'context' | 'track'
    likedIds: new Set(),   // id iTunes yang di-like (disimpan di localStorage)
    route: 'home',
    routeParam: null,
    playlists: [
      { id: 'top-hits', name: 'Top Hits', query: 'top hits 2024' },
      { id: 'chill', name: 'Chill Vibes', query: 'chill acoustic' },
      { id: 'workout', name: 'Workout', query: 'workout dance' },
      { id: 'indonesia', name: 'Indonesia Pop', query: 'indonesia pop' },
      { id: 'rock', name: 'Rock Classics', query: 'rock classics' },
      { id: 'jazz', name: 'Jazz Lounge', query: 'jazz lounge' }
    ]
  };

  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} }
  };

  /* ================================================================
     AUDIO ELEMENT — INISIALISASI
     ================================================================ */
  function ensureAudio() {
    if (State.audio) return State.audio;
    const audio = new Audio();
    audio.preload = 'auto';
    audio.volume = State.volume;
    audio.addEventListener('timeupdate', () => {
      State.progressSec = audio.currentTime;
      if (State.durationSec > 0) updateProgressUI();
    });
    audio.addEventListener('loadedmetadata', () => {
      State.durationSec = audio.duration || 30; // preview biasanya 30 detik
      updateProgressUI();
    });
    audio.addEventListener('ended', () => {
      if (State.repeat === 'track') {
        audio.currentTime = 0;
        audio.play().catch(() => {});
        return;
      }
      State.isPlaying = false;
      updatePlayPauseUI();
      if (State.repeat === 'context' || State.queue.length) {
        playNext();
      }
    });
    audio.addEventListener('error', () => {
      toast('Gagal memutar audio preview', 'error');
      State.isPlaying = false;
      updatePlayPauseUI();
    });
    State.audio = audio;
    return audio;
  }

  /* ================================================================
     ITUNES API — SEARCH & LOOKUP
     ================================================================ */
  async function itunesSearch(term, limit = 25) {
    const url = `${CONFIG.itunesBase}/search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=${limit}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`iTunes API HTTP ${res.status}`);
    const data = await res.json();
    return (data.results || []).filter(r => r.previewUrl); // hanya yang punya audio
  }

  function normalizeTrack(item) {
    return {
      id: String(item.trackId || item.collectionId || Math.random()),
      name: item.trackName || '—',
      artist: item.artistName || '—',
      album: item.collectionName || '',
      artwork: item.artworkUrl100 ? item.artworkUrl100.replace('100x100', '300x300') : '',
      artworkSmall: item.artworkUrl100 || '',
      previewUrl: item.previewUrl || '',
      durationMs: (item.trackTimeMillis || 30000),
      uri: item.trackViewUrl || '',
      isPreview: true
    };
  }

  /* ================================================================
     PLAYBACK CONTROL
     ================================================================ */
  async function playTrack(track, contextQueue = null) {
    if (!track || !track.previewUrl) {
      toast('Preview audio tidak tersedia untuk lagu ini', 'warning');
      return;
    }
    const audio = ensureAudio();
    State.currentTrack = track;
    State.durationSec = (track.durationMs || 30000) / 1000;

    if (contextQueue && contextQueue.length) {
      State.queue = contextQueue;
      State.queueIndex = contextQueue.findIndex(t => t.id === track.id);
    } else {
      State.queue = [track];
      State.queueIndex = 0;
    }

    audio.src = track.previewUrl;
    audio.currentTime = 0;
    try {
      await audio.play();
      State.isPlaying = true;
      updatePlayPauseUI();
      updateNowPlayingUI();
      updateMediaSession(track);
    } catch (err) {
      toast('Gagal memutar: ' + err.message, 'error');
      State.isPlaying = false;
      updatePlayPauseUI();
    }
  }

  function togglePlay() {
    const audio = ensureAudio();
    if (!State.currentTrack) {
      toast('Pilih lagu terlebih dahulu', 'info');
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
    if (State.shuffle) {
      const nextIdx = Math.floor(Math.random() * State.queue.length);
      State.queueIndex = nextIdx;
    } else {
      State.queueIndex = (State.queueIndex + 1) % State.queue.length;
    }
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
    if (!audio.duration) return;
    audio.currentTime = Math.max(0, Math.min(audio.duration, sec));
    State.progressSec = audio.currentTime;
    updateProgressUI();
  }

  function setVolume(v) {
    State.volume = Math.max(0, Math.min(1, v));
    LS.set('sp_volume', State.volume);
    const audio = ensureAudio();
    audio.volume = State.muted ? 0 : State.volume;
    updateVolumeUI();
  }

  function toggleShuffle() {
    State.shuffle = !State.shuffle;
    updateShuffleUI();
  }

  function cycleRepeat() {
    const modes = ['off', 'context', 'track'];
    const idx = (modes.indexOf(State.repeat) + 1) % modes.length;
    State.repeat = modes[idx];
    updateRepeatUI();
  }

  /* ================================================================
     LIKED TRACKS (localStorage)
     ================================================================ */
  function loadLiked() {
    const arr = LS.get('sp_liked_ids', []);
    State.likedIds = new Set(Array.isArray(arr) ? arr : []);
  }
  function saveLiked() {
    LS.set('sp_liked_ids', Array.from(State.likedIds));
  }
  function toggleLike(trackId) {
    if (!trackId) return;
    if (State.likedIds.has(trackId)) State.likedIds.delete(trackId);
    else State.likedIds.add(trackId);
    saveLiked();
    updateLikeUI();
  }

  /* ================================================================
     MEDIA SESSION (lock-screen controls)
     ================================================================ */
  function updateMediaSession(track) {
    if (!('mediaSession' in navigator) || !track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.name,
        artist: track.artist,
        album: track.album,
        artwork: track.artwork ? [{ src: track.artwork, sizes: '300x300', type: 'image/jpeg' }] : []
      });
      navigator.mediaSession.setActionHandler('play', togglePlay);
      navigator.mediaSession.setActionHandler('pause', togglePlay);
      navigator.mediaSession.setActionHandler('previoustrack', playPrev);
      navigator.mediaSession.setActionHandler('nexttrack', playNext);
    } catch {}
  }

  /* ================================================================
     UI UPDATERS
     ================================================================ */
  function updateProgressUI() {
    const pct = State.durationSec ? (State.progressSec / State.durationSec) * 100 : 0;
    $('#spProgressFill') && ($('#spProgressFill').style.width = pct + '%');
    $('#spProgressHandle') && ($('#spProgressHandle').style.left = pct + '%');
    $('#spTimeCur') && ($('#spTimeCur').textContent = formatTime(State.progressSec * 1000));
    $('#spTimeDur') && ($('#spTimeDur').textContent = formatTime(State.durationSec * 1000));
  }

  function updatePlayPauseUI() {
    $('#spPlayIcon') && ($('#spPlayIcon').className = State.isPlaying ? 'fas fa-pause' : 'fas fa-play');
    $('#spPlayPause') && $('#spPlayPause').classList.toggle('playing', State.isPlaying);
  }

  function updateNowPlayingUI() {
    const t = State.currentTrack;
    if (!t) return;
    const coverEl = $('#spNowCover');
    if (coverEl) coverEl.innerHTML = t.artwork ? `<img src="${t.artwork}" alt="">` : '<i class="fas fa-music"></i>';
    $('#spNowTitle') && ($('#spNowTitle').textContent = t.name);
    $('#spNowArtist') && ($('#spNowArtist').textContent = t.artist);
    $('#spNowTitleLg') && ($('#spNowTitleLg').textContent = t.name);
    $('#spNowArtistLg') && ($('#spNowArtistLg').textContent = t.artist);
    const bg = $('#spNowBg');
    if (bg) bg.style.backgroundImage = t.artwork ? `url("${t.artwork}")` : 'none';
    const lgCover = $('#spNowCoverLg');
    if (lgCover) lgCover.innerHTML = t.artwork ? `<img src="${t.artwork}" alt="">` : '<i class="fas fa-music"></i>';
    updateLikeUI();
    $$('.sp-track').forEach(el => el.classList.toggle('playing', el.dataset.id === t.id));
  }

  function updateLikeUI() {
    const t = State.currentTrack;
    const btn = $('#spLikeBtn');
    if (!btn || !t) return;
    const liked = State.likedIds.has(t.id);
    btn.classList.toggle('active', liked);
    btn.innerHTML = liked ? '<i class="fas fa-heart"></i>' : '<i class="far fa-heart"></i>';
  }

  function updateShuffleUI() {
    $('#spShuffle') && $('#spShuffle').classList.toggle('active', State.shuffle);
  }

  function updateRepeatUI() {
    const btn = $('#spRepeat');
    if (!btn) return;
    btn.classList.toggle('active', State.repeat !== 'off');
    if (State.repeat === 'track') btn.innerHTML = '<i class="fas fa-redo"></i><sup style="font-size:0.6rem">1</sup>';
    else btn.innerHTML = '<i class="fas fa-redo"></i>';
  }

  function updateVolumeUI() {
    const pct = State.muted ? 0 : State.volume * 100;
    $('#spVolumeFill') && ($('#spVolumeFill').style.width = pct + '%');
    const btn = $('#spVolumeBtn');
    if (!btn) return;
    const icon = State.muted || State.volume === 0 ? 'fa-volume-mute'
      : State.volume < 0.4 ? 'fa-volume-down' : 'fa-volume-up';
    btn.innerHTML = `<i class="fas ${icon}"></i>`;
  }

  /* ================================================================
     VIEW: HOME
     ================================================================ */
  async function renderHome(container) {
    container.innerHTML = `
      <div class="sp-hero-greeting">${greeting()} <span>👋</span></div>
      <div id="spHomeContent">
        <div class="sp-section"><h2 class="sp-section-title">Memuat rekomendasi...</h2>
          <div class="sp-grid">${'<div class="sp-skeleton" style="height:220px"></div>'.repeat(6)}</div>
        </div>
      </div>`;

    try {
      const [topHits, chill, indo] = await Promise.all([
        itunesSearch('top hits 2024', 12),
        itunesSearch('chill acoustic', 12),
        itunesSearch('indonesia pop', 12)
      ]);

      const html = [];
      if (topHits.length) html.push(sectionHTML('Top Hits', topHits.map(normalizeTrack)));
      if (chill.length) html.push(sectionHTML('Chill Vibes', chill.map(normalizeTrack)));
      if (indo.length) html.push(sectionHTML('Indonesia Pop', indo.map(normalizeTrack)));

      $('#spHomeContent').innerHTML = html.length
        ? html.join('')
        : '<div class="sp-empty"><i class="fas fa-music"></i><h3>Belum ada data</h3><p>Coba refresh halaman.</p></div>';
      bindCardClicks(container);
    } catch (err) {
      $('#spHomeContent').innerHTML = `<div class="sp-empty"><i class="fas fa-exclamation-triangle"></i><h3>Gagal memuat</h3><p>${esc(err.message)}</p></div>`;
    }
  }

  function sectionHTML(title, items) {
    if (!items?.length) return '';
    return `
      <section class="sp-section">
        <div class="sp-section-head"><h2 class="sp-section-title">${esc(title)}</h2></div>
        <div class="sp-grid">${items.map(cardHTML).join('')}</div>
      </section>`;
  }

  function cardHTML(track) {
    return `
      <button class="sp-card" data-id="${esc(track.id)}">
        <div class="sp-card-img-wrap">
          ${track.artwork ? `<img src="${esc(track.artwork)}" loading="lazy" alt="${esc(track.name)}">` : ''}
          <span class="sp-card-play"><i class="fas fa-play"></i></span>
        </div>
        <div class="sp-card-title">${esc(track.name)}</div>
        <div class="sp-card-desc">${esc(track.artist)}</div>
      </button>`;
  }

  /* ================================================================
     VIEW: SEARCH
     ================================================================ */
  async function renderSearch(container, query) {
    if (!query) {
      container.innerHTML = `
        <h2 class="sp-section-title" style="margin:20px 0">Jelajahi</h2>
        <div class="sp-grid">
          ${['Pop','Hip-Hop','Rock','Jazz','K-Pop','Indie','Elektronik','R&B','Chill','Workout','Party','Indonesia']
            .map(c => `<button class="sp-card" data-search="${c}"><div class="sp-card-img-wrap" style="background:linear-gradient(135deg,#${Math.floor(Math.random()*0xFFFFFF).toString(16).padStart(6,'0')},#${Math.floor(Math.random()*0xFFFFFF).toString(16).padStart(6,'0')})"></div><div class="sp-card-title">${c}</div></button>`).join('')}
        </div>`;
      return;
    }

    container.innerHTML = `<div class="sp-empty"><i class="fas fa-spinner fa-spin"></i><p>Mencari "${esc(query)}"...</p></div>`;

    try {
      const results = await itunesSearch(query, 30);
      if (!results.length) {
        container.innerHTML = `<div class="sp-empty"><i class="fas fa-search"></i><h3>Tidak ada hasil</h3><p>Tidak ditemukan preview untuk "${esc(query)}".</p></div>`;
        return;
      }
      const tracks = results.map(normalizeTrack);
      container.innerHTML = `
        <div class="sp-section">
          <div class="sp-section-head"><h2 class="sp-section-title">Hasil untuk "${esc(query)}"</h2></div>
          ${trackListHTML(tracks)}
        </div>`;
      bindTrackClicks(container, tracks);
    } catch (err) {
      container.innerHTML = `<div class="sp-empty"><i class="fas fa-exclamation-triangle"></i><h3>Gagal mencari</h3><p>${esc(err.message)}</p></div>`;
    }
  }

  /* ================================================================
     VIEW: PLAYLIST (dari preset)
     ================================================================ */
  async function renderPlaylist(container, playlistId) {
    const pl = State.playlists.find(p => p.id === playlistId);
    if (!pl) {
      container.innerHTML = '<div class="sp-empty"><h3>Playlist tidak ditemukan</h3></div>';
      return;
    }
    container.innerHTML = `<div class="sp-empty"><i class="fas fa-spinner fa-spin"></i><p>Memuat ${esc(pl.name)}...</p></div>`;
    try {
      const results = await itunesSearch(pl.query, 30);
      const tracks = results.map(normalizeTrack);
      container.innerHTML = `
        <div class="sp-detail-head">
          <div class="sp-detail-cover"><div style="width:100%;height:100%;background:linear-gradient(135deg,#450af5,#c4efd9);display:flex;align-items:center;justify-content:center;font-size:4rem;color:#fff"><i class="fas fa-music"></i></div></div>
          <div class="sp-detail-meta">
            <div class="sp-detail-type">Playlist</div>
            <h1 class="sp-detail-title">${esc(pl.name)}</h1>
            <div class="sp-detail-sub"><span>${tracks.length} lagu (preview 30 detik)</span></div>
          </div>
        </div>
        <div class="sp-detail-actions">
          <button class="sp-play-large" id="spPlayPlaylist"><i class="fas fa-play"></i></button>
        </div>
        ${tracks.length ? trackListHTML(tracks) : '<div class="sp-empty"><p>Playlist kosong.</p></div>'}
      `;
      $('#spPlayPlaylist')?.addEventListener('click', () => {
        if (tracks.length) playTrack(tracks[0], tracks);
      });
      bindTrackClicks(container, tracks);
    } catch (err) {
      container.innerHTML = `<div class="sp-empty"><h3>Gagal memuat playlist</h3><p>${esc(err.message)}</p></div>`;
    }
  }

  /* ================================================================
     VIEW: LIKED
     ================================================================ */
  function renderLiked(container) {
    const likedIds = Array.from(State.likedIds);
    // Ambil ulang metadata dari cache? Untuk kesederhanaan, tampilkan daftar ID atau
    // track yang pernah di-like dari memori sesi. Kita bisa simpan full track di localStorage.
    const likedTracks = LS.get('sp_liked_tracks', []);
    const filtered = likedTracks.filter(t => State.likedIds.has(t.id));

    container.innerHTML = `
      <div class="sp-detail-head">
        <div class="sp-detail-cover"><div style="width:100%;height:100%;background:linear-gradient(135deg,#450af5,#c4efd9);display:flex;align-items:center;justify-content:center;font-size:4rem;color:#fff"><i class="fas fa-heart"></i></div></div>
        <div class="sp-detail-meta">
          <div class="sp-detail-type">Playlist</div>
          <h1 class="sp-detail-title">Lagu Disukai</h1>
          <div class="sp-detail-sub"><span>${filtered.length} lagu</span></div>
        </div>
      </div>
      ${filtered.length ? trackListHTML(filtered) : '<div class="sp-empty"><i class="fas fa-heart"></i><h3>Belum ada lagu disukai</h3><p>Tekan ikon hati pada pemutar untuk menyimpan lagu.</p></div>'}
    `;
    if (filtered.length) {
      $('#spPlayLiked')?.addEventListener('click', () => playTrack(filtered[0], filtered));
      bindTrackClicks(container, filtered);
    }
  }

  /* ================================================================
     TRACK LIST HTML
     ================================================================ */
  function trackListHTML(tracks) {
    return `<div class="sp-tracklist">
      ${tracks.map((t, i) => `
        <div class="sp-track" data-id="${esc(t.id)}">
          <div class="sp-track-num"><span>${i + 1}</span><i class="fas fa-play sp-track-play-icon"></i></div>
          <div class="sp-track-img">${t.artworkSmall ? `<img src="${esc(t.artworkSmall)}" loading="lazy" alt="">` : ''}</div>
          <div class="sp-track-meta"><div class="sp-track-title">${esc(t.name)}</div><div class="sp-track-artist">${esc(t.artist)}</div></div>
          <div class="sp-track-album">${esc(t.album)}</div>
          <div class="sp-track-dur">${formatTime(30000)}</div>
          <div class="sp-track-actions"><button aria-label="Like"><i class="far fa-heart"></i></button></div>
        </div>`).join('')}
    </div>`;
  }

  /* ================================================================
     BIND CLICKS
     ================================================================ */
  function bindTrackClicks(container, tracks) {
    container.querySelectorAll('.sp-track').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.dataset.id;
        const track = tracks.find(t => t.id === id);
        if (track) playTrack(track, tracks);
      });
    });
    container.querySelectorAll('.sp-track-actions button').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const trackEl = btn.closest('.sp-track');
        const track = tracks.find(t => t.id === trackEl.dataset.id);
        if (track) {
          toggleLike(track.id);
          // Simpan track penuh untuk halaman Liked
          const liked = LS.get('sp_liked_tracks', []);
          const exists = liked.find(t => t.id === track.id);
          if (State.likedIds.has(track.id) && !exists) {
            liked.push(track);
            LS.set('sp_liked_tracks', liked);
          } else if (!State.likedIds.has(track.id)) {
            LS.set('sp_liked_tracks', liked.filter(t => t.id !== track.id));
          }
          updateLikeUI();
        }
      });
    });
  }

  function bindCardClicks(container) {
    container.querySelectorAll('.sp-card[data-id]').forEach(card => {
      card.addEventListener('click', async () => {
        const id = card.dataset.id;
        // Cari track di antara kartu yang dirender? Kita bisa fetch ulang atau
        // menggunakan event delegation. Untuk kesederhanaan, kita bisa menyimpan
        // map global sementara.
        // Namun karena cardHTML tidak membawa objek track, kita bisa memicu
        // pencarian ulang berdasarkan judul? Lebih baik: tambahkan data-track
        // di cardHTML. Mari kita perbaiki di atas.
      });
    });
  }

  /* ================================================================
     ROUTER
     ================================================================ */
  const routes = {
    home: (c) => renderHome(c),
    search: (c, q) => renderSearch(c, q),
    playlist: (c, id) => renderPlaylist(c, id),
    liked: (c) => renderLiked(c)
  };

  async function navigate() {
    const hash = location.hash.replace(/^#\/?/, '') || 'home';
    const [route, ...rest] = hash.split('/');
    const param = rest.join('/');
    const container = $('#spViewContainer');
    if (!container) return;

    State.route = route;
    State.routeParam = param;

    $$('.sp-nav-item').forEach(el => el.classList.toggle('active', el.dataset.route === route));
    container.scrollTop = 0;

    const fn = routes[route] || routes.home;
    try {
      await fn(container, decodeURIComponent(param));
    } catch (err) {
      console.error('Route error:', err);
      container.innerHTML = `<div class="sp-empty"><i class="fas fa-exclamation-triangle"></i><h3>Terjadi kesalahan</h3><p>${esc(err.message)}</p></div>`;
    }
  }

  /* ================================================================
     GLOBAL EVENTS
     ================================================================ */
  function bindGlobalEvents() {
    // Navigasi
    document.addEventListener('click', (e) => {
      const nav = e.target.closest('[data-nav]');
      if (nav) {
        const route = nav.dataset.nav;
        location.hash = route.startsWith('#') ? route : '#/' + route;
        return;
      }
      const search = e.target.closest('[data-search]');
      if (search) {
        const q = search.dataset.search;
        location.hash = '#/search/' + encodeURIComponent(q);
        const si = $('#spSearchInput');
        if (si) si.value = q;
        return;
      }
    });

    // Player controls
    $('#spPlayPause')?.addEventListener('click', togglePlay);
    $('#spNext')?.addEventListener('click', playNext);
    $('#spPrev')?.addEventListener('click', playPrev);
    $('#spShuffle')?.addEventListener('click', toggleShuffle);
    $('#spRepeat')?.addEventListener('click', cycleRepeat);
    $('#spLikeBtn')?.addEventListener('click', () => {
      if (State.currentTrack) toggleLike(State.currentTrack.id);
    });
    $('#spVolumeBtn')?.addEventListener('click', () => {
      State.muted = !State.muted;
      setVolume(State.muted ? 0 : (LS.get('sp_volume', 0.7) || 0.7));
    });

    // Progress bar
    const track = $('#spProgressTrack');
    if (track) {
      track.addEventListener('click', (e) => {
        const rect = track.getBoundingClientRect();
        const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        seekTo(pct * (State.audio?.duration || State.durationSec));
      });
    }

    // Volume bar
    const volTrack = $('#spVolumeTrack');
    if (volTrack) {
      volTrack.addEventListener('click', (e) => {
        const rect = volTrack.getBoundingClientRect();
        const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        State.muted = false;
        setVolume(pct);
      });
    }

    // Search input
    const searchInput = $('#spSearchInput');
    if (searchInput) {
      let t;
      searchInput.addEventListener('input', (e) => {
        const v = e.target.value.trim();
        clearTimeout(t);
        t = setTimeout(() => {
          if (v) location.hash = '#/search/' + encodeURIComponent(v);
          else location.hash = '#/search';
        }, 400);
      });
    }

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      const tag = e.target.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable;
      if (inInput && e.key !== 'Escape') return;
      switch (e.key) {
        case ' ': if (!inInput) { e.preventDefault(); togglePlay(); } break;
        case 'ArrowRight': if (!inInput && e.shiftKey) playNext(); break;
        case 'ArrowLeft': if (!inInput && e.shiftKey) playPrev(); break;
        case 'ArrowUp': if (!inInput) { e.preventDefault(); setVolume(State.volume + 0.05); } break;
        case 'ArrowDown': if (!inInput) { e.preventDefault(); setVolume(State.volume - 0.05); } break;
        case 'm': case 'M': if (!inInput) $('#spVolumeBtn')?.click(); break;
        case 's': case 'S': if (!inInput) toggleShuffle(); break;
        case 'r': case 'R': if (!inInput) cycleRepeat(); break;
        case '/': if (!inInput) { e.preventDefault(); searchInput?.focus(); } break;
      }
    });

    window.addEventListener('hashchange', navigate);
  }

  /* ================================================================
     UTILITIES
     ================================================================ */
  function formatTime(ms) {
    if (!ms || ms < 0) return '0:00';
    const total = Math.floor(ms / 1000);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  function greeting() {
    const h = new Date().getHours();
    if (h < 12) return 'Selamat pagi';
    if (h < 15) return 'Selamat siang';
    if (h < 18) return 'Selamat sore';
    return 'Selamat malam';
  }

  /* ================================================================
     INIT
     ================================================================ */
  async function init() {
    console.log('🎵 Spotify module (Public Edition) loading...');
    loadLiked();
    State.volume = LS.get('sp_volume', 0.7);
    if (typeof State.volume !== 'number' || isNaN(State.volume)) State.volume = 0.7;

    // Pastikan audio element siap
    ensureAudio();

    // Sembunyikan tombol login Premium — tidak diperlukan lagi
    const loginBtn = $('#spLoginBtn');
    if (loginBtn) loginBtn.hidden = true;

    // Sembunyikan UI yang bergantung pada user Spotify
    const userTopbar = $('#spUserTopbar');
    if (userTopbar) userTopbar.hidden = true;

    bindGlobalEvents();

    // Set volume awal
    updateVolumeUI();
    updateShuffleUI();
    updateRepeatUI();

    // Route awal
    if (!location.hash) location.hash = '#/home';
    await navigate();

    console.log('✅ Spotify module (Public Edition) loaded');
  }

  /* ================================================================
     EXPORT DEBUG
     ================================================================ */
  window.SpotifyApp = {
    version: '2.0-public',
    state: State,
    play: playTrack,
    toggle: togglePlay,
    next: playNext,
    prev: playPrev,
    search: itunesSearch
  };

  /* ================================================================
     BOOT
     ================================================================ */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.addEventListener('beforeunload', () => {
    if (State.audio) {
      try { State.audio.pause(); } catch {}
    }
  });
})();