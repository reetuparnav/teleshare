/* Teleshare extension content script.
 *
 * Finds the main <video> on the page (Netflix, Prime, Disney+, YouTube, Vimeo, any site),
 * including one inside an embedded player from another site, connects to a Teleshare server,
 * and keeps that video in sync with the room.
 *
 * Telling the user's clicks apart from the site's own behaviour is the hard part on someone
 * else's player. We only treat a play/pause/seek as the user's if (a) there was a real
 * (isTrusted) click or key press in the last moment, and (b) it disagrees with the room.
 * Site autoplay, buffering pauses and our own corrections therefore never broadcast,
 * which is what prevents the "everyone keeps pausing each other" loops.
 */
(() => {
  'use strict';
  if (window.__teleshare) return;
  window.__teleshare = true;
  // Inside an iframe (an embedded player from another site) we only act as a remote control
  // for the top page, which owns the party. See runFrameAgent at the bottom.
  if (window.top !== window) { runFrameAgent(); return; }

  const DEFAULT_SERVER = 'https://teleshare-qcf9.onrender.com';
  const WAKING = 'Waking up the server… (can take up to a minute)';
  const IS_NETFLIX = /(^|\.)netflix\.com$/.test(location.hostname);
  const HARD_DRIFT = IS_NETFLIX ? 1.5 : 1.0;
  const SEEK_COOLDOWN = IS_NETFLIX ? 2500 : 1200;
  const USER_INPUT_WINDOW = 1500;

  const safe = (fn, fb = null) => { try { return fn(); } catch (_) { return fb; } };
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const randId = (n = 12) => {
    const a = new Uint8Array(n); crypto.getRandomValues(a);
    return Array.from(a, (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');
  };
  const fmt = (s) => {
    if (!Number.isFinite(s) || s < 0) s = 0; s = Math.floor(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  };
  const IS_PRIME = /(^|\.)primevideo\.com$/.test(location.hostname) ||
    (/(^|\.)amazon\.[a-z.]+$/.test(location.hostname) && /\/(gp\/video|video)\//.test(location.pathname));

  // Identifies "the same video page". Tracking junk is ignored (Netflix's ?trackId=…, Amazon's
  // /ref=… path segments), but query params that usually name the video or episode count
  // (YouTube's ?v=, many sites' ?ep= / ?episode= / ?id=).
  const EPISODE_PARAMS = /^(v|ep|episode|episode_?id|eid|e|id|vid|video|video_?id|s|season)$/i;
  // Some sites route with the hash (SweetFox: https://sweetfox.st/#watch/movie/123?s=1&e=1),
  // so that part says which film it is and must be kept. A plain #anchor, or our own
  // teleshare=/server= invite params, are dropped.
  const OUR_PARAMS = /^(teleshare|server)$/;
  function hashRoute(hash) {
    const h = String(hash || '').replace(/^#/, '');
    const qi = h.indexOf('?');
    const path = qi < 0 ? h : h.slice(0, qi);
    if (!path || path.includes('=') || !(/^[/!]/.test(path) || path.includes('/'))) return '';
    const query = qi < 0 ? '' : h.slice(qi + 1).split('&').filter((kv) => kv && !OUR_PARAMS.test(kv.split('=')[0])).join('&');
    return '#' + path + (query ? '?' + query : '');
  }
  const pageKey = (url) => safe(() => {
    const u = new URL(url);
    const keep = [...u.searchParams].filter(([k]) => EPISODE_PARAMS.test(k)).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => k + '=' + v).join('&');
    const route = hashRoute(u.hash);
    return u.origin + u.pathname.replace(/\/ref=[^/]*/g, '').replace(/\/+$/, '') + (keep ? '?' + keep : '') +
      route.replace(/([?&])t=[^&]*&?/, '$1').replace(/[?&]$/, '');
  }, url);
  const cleanUrl = () => location.href.split('#')[0] + hashRoute(location.hash);
  // A link to url that also joins the party. On a hash-routed site the params go after the
  // route, so the site still opens the right film.
  function inviteFor(url, room, server) {
    const i = url.indexOf('#');
    const base = i < 0 ? url : url.slice(0, i), route = i < 0 ? '' : hashRoute(url.slice(i));
    const params = 'teleshare=' + room + '&server=' + encodeURIComponent(server);
    return route ? base + route + (route.includes('?') ? '&' : '?') + params : base + '#' + params;
  }

  // ------------------------------------------------------------ settings & session
  let settings = { server: DEFAULT_SERVER, name: '' };
  const SESSION_KEY = 'teleshare.session';
  let session = null; // { room, server, start? }
  let clientId = safe(() => sessionStorage.getItem('teleshare.clientId'));
  if (!clientId) { clientId = randId(); safe(() => sessionStorage.setItem('teleshare.clientId', clientId)); }

  function saveSession() { safe(() => (session ? sessionStorage.setItem(SESSION_KEY, JSON.stringify(session)) : sessionStorage.removeItem(SESSION_KEY))); }
  function normServer(s) { s = String(s || '').trim().replace(/\/+$/, ''); return /^https?:\/\/[^/]+/.test(s) ? s : DEFAULT_SERVER; }

  // ------------------------------------------------------------ clock
  const clock = {
    offset: 0, samples: [],
    now() { return Date.now() + this.offset; },
    onPong(c, s) {
      const rtt = Date.now() - c; if (!(rtt >= 0 && rtt < 10000)) return;
      const off = s - (c + rtt / 2);
      if (this.samples.length && Math.abs(off - this.offset) > 1000) this.samples = [];
      this.samples.push({ rtt, off }); if (this.samples.length > 12) this.samples.shift();
      this.offset = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off;
    },
  };

  // ------------------------------------------------------------ room state
  let me = { id: clientId, name: '' };
  let state = null;
  let members = [];
  const chatIds = new Set();
  const pendingChat = new Map();
  let everJoined = false;

  const expectedAt = (s, at) => (!s ? 0 : s.playing ? s.position + ((at - s.updatedAt) / 1000) * (s.rate || 1) : s.position);
  const expected = () => expectedAt(state, clock.now());
  // What this tab is watching right now. On most sites that's the page address, but Prime Video
  // keeps the same address across episodes, so there the episode shown in its player counts.
  let identity = { key: pageKey(cleanUrl()), ep: null };
  const mediaKey = (media) => media.key || pageKey(media.url);
  const roomMatchesPage = () => !!(state && state.media && state.media.kind === 'page' && mediaKey(state.media) === identity.key);

  // ------------------------------------------------------------ connection
  const conn = {
    ws: null, joined: false, attempt: 0, timer: null, pingTimer: null, lastMsg: 0,
    connect() {
      clearTimeout(this.timer);
      if (!session || (this.ws && this.ws.readyState <= 1)) return;
      let ws;
      try { ws = new WebSocket(session.server.replace(/^http/, 'ws') + '/ws'); }
      catch (e) { ui.status('bad', 'Bad server address'); return; }
      this.ws = ws;
      ui.status('wait', everJoined ? 'Reconnecting…' : this.attempt ? WAKING : 'Connecting…');
      // An attempt can hang while a sleeping (free-tier) server boots. Don't wait on it forever:
      // give up after a few seconds and try again, so nobody has to refresh the page.
      clearTimeout(this.connectTimer); clearTimeout(this.slowTimer);
      this.connectTimer = setTimeout(() => { if (this.ws === ws && ws.readyState === 0) { safe(() => ws.close()); this.dropped(1006); } }, 8000);
      this.slowTimer = setTimeout(() => { if (this.ws === ws && ws.readyState === 0 && !everJoined) ui.status('wait', WAKING); }, 2500);
      ws.onopen = () => {
        if (this.ws !== ws) return;
        clearTimeout(this.connectTimer); clearTimeout(this.slowTimer);
        this.lastMsg = Date.now();
        for (let i = 0; i < 5; i++) setTimeout(() => this.ping(), i * 120);
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => this.watchdog(), 4000);
        ws.send(JSON.stringify({ t: 'join', room: session.room, name: settings.name, clientId, rejoin: everJoined }));
      };
      ws.onmessage = (e) => {
        if (this.ws !== ws) return;
        this.lastMsg = Date.now();
        let m; try { m = JSON.parse(e.data); } catch (_) { return; }
        onMessage(m);
      };
      ws.onclose = (e) => { if (this.ws === ws) this.dropped(e.code); };
      ws.onerror = () => {};
    },
    dropped(code) {
      this.ws = null; this.joined = false; clearInterval(this.pingTimer);
      clearTimeout(this.connectTimer); clearTimeout(this.slowTimer);
      if (!session) return;
      if (code === 4000) { ui.status('bad', 'Opened in another tab'); return; }
      // Before the first successful join the server is most likely just waking up: retry often.
      const cap = everJoined ? 10000 : 3000;
      const delay = Math.min(cap, 500 * 2 ** this.attempt) * (0.6 + Math.random() * 0.4);
      this.attempt++;
      if (everJoined) ui.status('bad', 'Reconnecting…'); else ui.status('wait', WAKING);
      this.timer = setTimeout(() => this.connect(), delay);
    },
    ping() { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ t: 'ping', c: Date.now() })); },
    watchdog() {
      if (Date.now() - this.lastMsg > 12000) { const ws = this.ws; safe(() => ws.close()); this.dropped(1006); return; }
      this.ping();
    },
    send(msg) { if (this.ws && this.ws.readyState === 1 && this.joined) { this.ws.send(JSON.stringify(msg)); return true; } return false; },
    close() { clearTimeout(this.timer); clearTimeout(this.connectTimer); clearTimeout(this.slowTimer); clearInterval(this.pingTimer); const ws = this.ws; this.ws = null; this.joined = false; safe(() => ws.close()); },
    nudge() { if (!session) return; if (!this.ws) { this.attempt = 0; this.connect(); } else if (this.ws.readyState === 1) this.watchdog(); },
  };
  window.addEventListener('online', () => conn.nudge());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { conn.nudge(); tick(); } });

  function onMessage(m) {
    switch (m.t) {
      case 'pong': clock.onPong(m.c, m.s); break;
      case 'welcome': {
        conn.joined = true; conn.attempt = 0; everJoined = true; me = m.you;
        ui.status('ok', 'Connected');
        applyState(m.state, true);
        members = m.members; ui.members();
        for (const msg of m.chat) addChat(msg);
        for (const [id, text] of pendingChat) { if (chatIds.has(id)) pendingChat.delete(id); else conn.send({ t: 'chat', id, text }); }
        // Starting a party from this tab: the room adopts this page and where we are in it.
        if (session.start) {
          session.start = false; saveSession();
          identity = pageIdentity();
          sendLoad(false);
        }
        break;
      }
      case 'state': applyState(m.state, false); break;
      case 'members': members = m.members; ui.members(); break;
      case 'chat': addChat(m.msg); break;
      case 'error': ui.toast(m.text); break;
    }
  }

  function pageTitle() {
    const t = document.title.replace(/\s*[-|–]\s*(Netflix|YouTube|Prime Video|Disney\+|Max|Hulu|Vimeo)\s*$/i, '')
      .replace(/^\s*(Prime Video|Amazon\.[a-z.]+)\s*:\s*/i, '').trim();
    return (t || location.hostname).slice(0, 120);
  }

  function applyState(next, force) {
    if (!next) return;
    if (!force && state && next.version < state.version) return;
    const prev = state;
    state = next;
    if (prev && !force && next.by && next.by !== me.name && roomMatchesPage()) {
      if (prev.playing !== next.playing) ui.toast(`${next.by} ${next.playing ? 'pressed play' : 'paused'}`);
      else if (Math.abs(expectedAt(prev, next.updatedAt) - next.position) > 1.5) ui.toast(`${next.by} jumped to ${fmt(next.position)}`);
    }
    const keyOf = (s) => (s && s.media ? mediaKey(s.media) : null);
    const mediaChanged = !!prev && !force && keyOf(prev) !== keyOf(next);
    if (mediaChanged && next.by && next.by !== me.name && next.media && next.media.kind === 'page') {
      ui.toast(`${next.by} moved the party to ${next.media.episode || next.media.title}`);
    }
    // Auto-follow when someone switches the party to a new page, or when we just arrived from an
    // invite. Never when we navigated away ourselves (that would yank us back).
    followMedia(mediaChanged || !!session.follow);
    if (session.follow && force) { session.follow = false; saveSession(); }
    seekCooldownUntil = 0;
    tick();
  }

  // The room is watching something on a different page: follow it if we can.
  function followMedia(autoFollow) {
    ui.banner(null);
    if (!state || !state.media) { ui.banner('Nothing is playing yet. Press play on a video and use “Bring everyone here”.', 'here'); return; }
    if (state.media.kind !== 'page') {
      ui.banner('This party is using a video on the Teleshare website.', 'open', session.server + '/r/' + session.room);
      return;
    }
    if (roomMatchesPage()) return;
    const target = new URL(state.media.url);
    const where = state.media.episode ? `“${state.media.episode}”` : `“${state.media.title}”`;
    if (target.origin === location.origin && autoFollow) {
      // Prime keeps one address for a whole season, so switching episodes means pressing the
      // right button in the page rather than navigating.
      if (IS_PRIME && /^prime#/.test(mediaKey(state.media)) && pageKey(state.media.url) === pageKey(cleanUrl())) {
        primeSwitchTo(state.media);
        return;
      }
      ui.banner(`Following the party to ${where}…`);
      // Session is kept in sessionStorage, so the reload rejoins (and keeps following) automatically.
      session.follow = true; saveSession();
      setTimeout(() => { if (state && state.media && !roomMatchesPage()) location.assign(state.media.url); }, 1200);
    } else if (target.origin === location.origin) {
      ui.banner(`The party is watching ${where}.`, 'open', inviteFor(state.media.url, session.room, session.server));
    } else {
      ui.banner(`The party is watching “${state.media.title}”${target.origin === location.origin ? '' : ' on ' + target.hostname}.`, 'open', inviteFor(state.media.url, session.room, session.server));
    }
  }

  // ------------------------------------------------------------ the page's video
  let video = null;
  let blocked = false;
  let seekCooldownUntil = 0;
  let ourSeekAt = 0;
  let boundAt = 0;
  let recentHardSeeks = [];
  let lastDrift = 0;
  let lastUserInput = 0;
  let playPending = false;

  // Real user input only (isTrusted). Synthetic events from the site's own scripts don't count.
  for (const type of ['pointerdown', 'pointerup', 'keydown', 'click']) {
    window.addEventListener(type, (e) => { if (e.isTrusted) lastUserInput = Date.now(); }, true);
  }
  const userJustActed = (ms = USER_INPUT_WINDOW) => Date.now() - lastUserInput < ms;

  // `video` is a handle with one interface whether the <video> is in this page or inside an
  // embedded iframe (then it's a proxy driven by messages from that frame's agent).
  // Handle: { key, currentTime, paused, ended, duration, readyState, seeking, playbackRate,
  //           play() -> Promise, pause(), seek(t), setRate(r) }

  const localHandles = new WeakMap();
  function localHandle(v) {
    if (localHandles.has(v)) return localHandles.get(v);
    const h = {
      key: 'local:' + randId(6), el: v,
      get currentTime() { return v.currentTime; }, get paused() { return v.paused; }, get ended() { return v.ended; },
      get duration() { return v.duration; }, get readyState() { return v.readyState; }, get seeking() { return v.seeking; },
      get playbackRate() { return v.playbackRate; },
      play: () => v.play(),
      pause: () => v.pause(),
      seek(t) {
        // Setting currentTime directly crashes Netflix's player (M7375); go through its API.
        if (IS_NETFLIX) window.postMessage({ __teleshare: 'nf-seek', ms: t * 1000 }, '*');
        else v.currentTime = t;
      },
      setRate(r) {
        if (IS_NETFLIX) return; // Netflix's player doesn't tolerate rate changes; seeks only.
        if (Math.abs(v.playbackRate - r) > 0.001) safe(() => { v.playbackRate = r; });
      },
    };
    const user = () => userJustActed();
    v.addEventListener('play', () => { if (video === h) onVideoEvent('play', user()); });
    v.addEventListener('pause', () => { if (video === h) onVideoEvent('pause', user()); });
    v.addEventListener('seeked', () => { if (video === h) onVideoEvent('seeked', userJustActed(3000)); });
    v.addEventListener('ended', () => { if (video === h) onVideoEvent('ended', false); });
    localHandles.set(v, h);
    return h;
  }

  // Latest report from each embedded frame's agent: frameId -> { snap, handle }
  const frames = new Map();
  function remoteHandle(frameId, vid) {
    const f = frames.get(frameId);
    if (f && f.handle && f.handle.vid === vid) return f.handle;
    const snap = () => (frames.get(frameId) || {}).snap || {};
    const cmd = (c, extra) => toFrame(frameId, Object.assign({ type: 'cmd', cmd: c, vid }, extra));
    const h = {
      key: 'frame:' + frameId + ':' + vid, vid, remote: true,
      get currentTime() {
        const s = snap();
        const moving = !s.paused && !s.seeking && s.readyState >= 3;
        return (s.t || 0) + (moving ? (Math.min(Date.now() - s.at, 1000) / 1000) * (s.rate || 1) : 0);
      },
      get paused() { return snap().paused !== false; }, get ended() { return !!snap().ended; },
      get duration() { return snap().duration || NaN; }, get readyState() { return snap().readyState || 0; },
      get seeking() { return !!snap().seeking; }, get playbackRate() { return snap().rate || 1; },
      play() {
        // The frame answers with { blocked } once its play() promise settles.
        return new Promise((resolve, reject) => {
          const f2 = frames.get(frameId); if (!f2) return reject(new Error('gone'));
          f2.pendingPlay = { resolve, reject, at: Date.now() };
          cmd('play');
        });
      },
      pause() { const s = snap(); s.paused = true; cmd('pause'); },
      seek(t) { const s = snap(); s.t = t; s.at = Date.now(); cmd('seek', { t }); },
      setRate(r) { if (Math.abs((snap().rate || 1) - r) > 0.004 || (r === 1 && snap().rate !== 1)) { snap().rate = r; cmd('rate', { r }); } },
    };
    if (f) f.handle = h;
    return h;
  }

  function toFrame(frameId, msg) { safe(() => chrome.runtime.sendMessage({ __ts: 'down', frameId, msg }).catch(() => {})); }
  function activateFrames() { toFrame('all', { type: 'activate' }); }

  function onFrameMessage(frameId, m) {
    let f = frames.get(frameId);
    if (m.type === 'snap') {
      if (!f) { f = {}; frames.set(frameId, f); }
      f.snap = Object.assign({}, m.snap, { at: Date.now() });
      f.seenAt = Date.now();
      if (f.handle && f.handle.vid !== m.snap.vid) f.handle = null;
    } else if (!f) {
      return;
    } else if (m.type === 'event') {
      if (f.snap) Object.assign(f.snap, m.snap, { at: Date.now() });
      const h = video && video.remote && video.key === 'frame:' + frameId + ':' + m.vid ? video : null;
      // A click inside the embedded player counts as the user's (the frame saw it), and so
      // does a click on this page's own controls around the embed.
      if (h) onVideoEvent(m.name, m.user || userJustActed(m.name === 'seeked' ? 3000 : USER_INPUT_WINDOW));
    } else if (m.type === 'played' && f.pendingPlay) {
      const p = f.pendingPlay; f.pendingPlay = null;
      if (m.blocked) { const e = new Error('blocked'); e.name = 'NotAllowedError'; p.reject(e); } else p.resolve();
    }
  }

  // The page's own best video, and each embed's best (as reported), compete on the same
  // terms: a visible video that has something loaded beats a hidden or empty one, then the
  // bigger one wins. Area alone isn't enough: some sites keep an empty <video> the same
  // size as the real one, just hidden.
  function findVideo() {
    const local = pickVideo();
    let best = local ? localHandle(local.v) : null, bestRank = local ? local.rank : null;
    const n = Date.now();
    for (const [frameId, f] of frames) {
      if (!f.snap || n - f.seenAt > 2500) continue;
      const rank = f.snap.rank || { tier: 0, area: f.snap.area || 0, playing: !f.snap.paused };
      if (!bestRank || betterRank(rank, bestRank)) { best = remoteHandle(frameId, f.snap.vid); bestRank = rank; }
    }
    return best;
  }

  function onVideoEvent(name, user) {
    if (!session || !roomMatchesPage() || !state || !video) return;
    // Players often pause around a seek, and a player that has just appeared (the viewer
    // pressed play to start it) jumps around while it starts up. Those come right after a
    // real click, so without this they'd be broadcast as the viewer's own pause or seek and
    // pause, or rewind, everyone else.
    // (A play is never harmful here: it only counts when the room is paused.)
    const n = Date.now();
    if (name === 'pause' && (video.seeking || n - ourSeekAt < 2000 || n - boundAt < 3000)) return;
    if (name === 'play') { if (!state.playing && user) act('play', video.currentTime); }
    else if (name === 'pause') { if (!video.ended && state.playing && user) act('pause', video.currentTime); }
    else if (name === 'seeked') {
      if (n - ourSeekAt < 1500 || n - boundAt < 3000) return; // our own correction landing, or the player starting up
      if (Math.abs(video.currentTime - expected()) > 1 && user) act('seek', video.currentTime);
    } else if (name === 'ended') {
      if (state.playing) conn.send({ t: 'ended', position: video.duration, mediaUrl: state.media.url });
    }
  }

  function bindVideo(h) {
    if ((h && h.key) === (video && video.key)) return;
    video = h;
    // A video that turns up while the party is already playing is someone joining: their
    // player is about to be jumped to the party's time.
    boundAt = session && state && state.playing ? Date.now() : 0;
    playPending = false;
    ui.refresh();
  }
  setInterval(() => {
    if (session) activateFrames();
    if (session || frames.size || document.querySelector('video')) bindVideo(findVideo());
    checkIdentity();
  }, 1000);

  // ------------------------------------------------------------ episode changes
  // Prime shows e.g. "Season 1, Ep. 5 Title" (or "Staffel 1, Folge 5 …") in its player. Only the
  // two numbers are used, so it works whatever language each viewer's Prime is in.
  let lastEp = null;
  function siteEpisode() {
    if (!IS_PRIME) return null;
    for (const sel of ['.atvwebplayersdk-subtitle-text', '[class*="webplayersdk-subtitle"]']) {
      const el = document.querySelector(sel);
      const text = el && el.textContent.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const two = text.match(/(\d+)\D{1,20}?(\d+)/);
      const one = text.match(/(\d+)/);
      const tag = two ? `s${+two[1]}e${+two[2]}` : one ? `e${+one[1]}` : null;
      if (!tag) continue;
      lastEp = { tag, label: text.slice(0, 80), vkey: video && video.key, dur: video ? video.duration : NaN };
      return lastEp;
    }
    // The label can vanish while the player hides its controls: keep the last one as long as
    // it's clearly still the same video.
    if (lastEp && video && video.key === lastEp.vkey && Math.abs((video.duration || 0) - (lastEp.dur || 0)) < 2) return lastEp;
    return null;
  }
  function pageIdentity() {
    const ep = siteEpisode();
    if (IS_PRIME && ep) return { key: 'prime#' + ep.tag, ep };
    return { key: pageKey(cleanUrl()), ep: null };
  }

  let pendingIdentity = null; // a change we've seen but that hasn't settled yet
  let lastNearEndAt = 0;
  function checkIdentity() {
    const now = pageIdentity();
    if (now.key === identity.key) { pendingIdentity = null; return; }
    if (!pendingIdentity || pendingIdentity.key !== now.key) {
      pendingIdentity = { key: now.key, since: Date.now(), byUser: userJustActed(6000), nearEnd: Date.now() - lastNearEndAt < 20000 };
      return;
    }
    if (Date.now() - pendingIdentity.since < 1500) return; // let the page settle (labels lag, players reload)
    const p = pendingIdentity; pendingIdentity = null;
    const prev = identity;
    identity = now;
    onIdentityChange(prev, p);
  }

  function onIdentityChange(prev, how) {
    if (!session || !conn.joined || !state || !state.media || state.media.kind !== 'page') { ui.refresh(); return; }
    if (roomMatchesPage()) { followMedia(false); seekCooldownUntil = 0; tick(); return; } // we caught up with the party
    const wasWithParty = mediaKey(state.media) === prev.key;
    // You moved on to another video while watching with the party, by clicking (e.g. "Next
    // episode") or because the episode ended and the site auto-played the next one: take
    // everyone along. Anything else (wandering off, the site doing things by itself) just shows
    // the "Bring everyone here" button instead.
    if (wasWithParty && (how.byUser || how.nearEnd) && video) {
      sendLoad(true);
    } else {
      followMedia(false);
    }
  }

  function sendLoad(move) {
    const ep = identity.ep;
    conn.send({
      t: 'load', page: true, move, url: cleanUrl(), title: pageTitle(), key: identity.key,
      episode: ep ? ep.label : undefined,
      position: video ? video.currentTime : 0, playing: video ? !video.paused : false,
    });
  }

  // Following the party to another Prime episode on the same season page.
  let primeSwitch = { tag: null, at: 0 };
  function primeSwitchTo(media) {
    const tag = mediaKey(media).slice('prime#'.length);
    const label = media.episode || tag.toUpperCase();
    if (primeSwitch.tag === tag && Date.now() - primeSwitch.at < 10000) return; // already on it
    primeSwitch = { tag, at: Date.now() };
    const clicked = clickPrimeEpisode(tag);
    ui.banner(clicked ? `Switching to “${label}”…` : null);
    setTimeout(() => {
      if (!state || !state.media || mediaKey(state.media) !== 'prime#' + tag || roomMatchesPage()) return;
      ui.banner(`The party moved to “${label}”. Press Next Episode, or pick it from the episode list, and you'll be synced right away.`, 'here');
    }, clicked ? 8000 : 0);
  }

  function clickPrimeEpisode(tag) {
    const m = tag.match(/^(?:s(\d+))?e(\d+)$/);
    if (!m) return false;
    const want = +m[2];
    const cur = identity.ep && identity.ep.tag.match(/^(?:s(\d+))?e(\d+)$/);
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    // 1. The very next episode: Prime's own "next episode" button in the player.
    if (cur && (cur[1] || '') === (m[1] || '') && +cur[2] + 1 === want) {
      const NEXT = /next episode|next up|nächste folge|nächste episode|épisode suivant|siguiente episodio|episodio siguiente|prossimo episodio|volgende aflevering/i;
      const next = [...document.querySelectorAll('button, [role="button"], a')].find((el) =>
        /nexttitle|nextup|next-up|next-episode/i.test(el.className + ' ' + (el.getAttribute('data-testid') || '')) ||
        NEXT.test((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '').slice(0, 60)));
      if (next) { next.click(); return true; }
    }
    // 2. The episode list on the season page (still in the page behind the player).
    const EP = new RegExp(`(^|[^\\d])(ep\\.?|episode|folge|épisode|episodio|aflevering|e)\\s*${want}(?!\\d)|^\\s*${want}\\.\\s`, 'i');
    const items = [...document.querySelectorAll('[data-automation-id*="ep"], li, [role="listitem"]')]
      .filter((el) => EP.test((el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200)));
    for (const item of items) {
      const play = item.querySelector('a[href*="autoplay"], [data-automation-id*="play"], a[aria-label], button[aria-label]') ||
        item.querySelector('a[href], button');
      if (play && (visible(play) || play.href)) { play.click(); return true; }
    }
    return false;
  }

  function seekTo(t) {
    ourSeekAt = Date.now();
    video.seek(t);
  }
  function setRate(r) { video.setRate(r); }
  function tryPlay() {
    if (playPending) return;
    playPending = true;
    let p = null;
    try { p = video.play(); } catch (_) { /* ignore */ }
    const h = video;
    const done = () => { if (video === h) playPending = false; };
    if (p && p.then) {
      p.then(() => { done(); setBlocked(false); }, (e) => { done(); if (e && e.name === 'NotAllowedError') setBlocked(true); });
      setTimeout(done, 3000); // a frame that never answers mustn't wedge us
    } else done();
  }
  function setBlocked(b) { if (blocked !== b) { blocked = b; ui.refresh(); } }

  function hardSeek(t) {
    const n = Date.now();
    seekTo(t);
    seekCooldownUntil = n + SEEK_COOLDOWN;
    recentHardSeeks = recentHardSeeks.filter((x) => n - x < 30000);
    recentHardSeeks.push(n);
    if (recentHardSeeks.length >= 5) { ui.toast('Your connection is struggling to keep up.'); recentHardSeeks = []; }
  }

  let lastDur = { key: null, dur: 0 };
  let holdUntil = 0;
  function tick() {
    ui.syncLabel();
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      const credits = Math.max(15, Math.min(90, video.duration * 0.1));
      if (video.currentTime > video.duration - credits) lastNearEndAt = Date.now(); // in the credits
      // The same <video> suddenly has a different length: the site swapped in another episode.
      // Don't drag it to the old episode's timestamp while we work out what it is.
      if (lastDur.key === video.key && Math.abs(lastDur.dur - video.duration) > 2) holdUntil = Date.now() + 4000;
      lastDur = { key: video.key, dur: video.duration };
    }
    if (!session || !video || !state || !roomMatchesPage() || video.readyState < 1) return;
    if (pendingIdentity || Date.now() < holdUntil) return;
    const n = Date.now();
    const dur = Number.isFinite(video.duration) ? video.duration : 0;
    let target = expected();
    if (dur > 0) target = clamp(target, 0, Math.max(0, dur - 0.1));
    const baseRate = state.rate || 1;

    if (!state.playing) {
      if (!video.paused) video.pause();
      setRate(baseRate);
      if (Math.abs(video.currentTime - target) > 0.5 && n > seekCooldownUntil) hardSeek(target);
      lastDrift = 0;
      return;
    }
    if (dur > 0 && expected() >= dur - 0.1) return;
    if (video.paused) {
      if (blocked) return;
      if (Math.abs(video.currentTime - target) > 0.5 && n > seekCooldownUntil) hardSeek(target);
      tryPlay();
      return;
    }
    if (video.seeking || video.readyState < 3 || n < seekCooldownUntil) return; // let it buffer / land
    const drift = video.currentTime - target;
    lastDrift = drift;
    if (Math.abs(drift) > HARD_DRIFT) { hardSeek(target + 0.1); setRate(baseRate); }
    else if (Math.abs(drift) > 0.05) setRate(baseRate * (1 - clamp(drift * 0.5, -0.08, 0.08)));
    else setRate(baseRate);
  }
  setInterval(tick, 250);

  function act(action, position) {
    if (!state || !state.media) return;
    if (!conn.joined) { ui.toast('Offline. Reconnecting…'); return; }
    const pos = Math.max(0, position);
    state = Object.assign({}, state, { position: pos, updatedAt: clock.now() },
      action === 'play' ? { playing: true } : action === 'pause' ? { playing: false } : {});
    seekCooldownUntil = 0;
    conn.send({ t: 'control', action, position: pos, mediaUrl: state.media.url });
  }

  async function bringEveryoneHere() {
    if (!video) {
      // An embedded player may not have reported in yet; give it a moment.
      activateFrames();
      await new Promise((r) => setTimeout(r, 700));
      bindVideo(findVideo());
    }
    if (!video) { ui.toast('No video found on this page yet.'); return; }
    identity = pageIdentity();
    sendLoad(true);
  }

  // ------------------------------------------------------------ chat
  function addChat(msg) {
    if (chatIds.has(msg.id)) return;
    chatIds.add(msg.id);
    const el = ui.chatItem(msg.id);
    if (el) { el.classList.remove('pending'); pendingChat.delete(msg.id); return; }
    ui.chat(msg, false);
  }
  function sendChat(text) {
    const id = randId();
    pendingChat.set(id, text);
    ui.chat({ id, from: me.id, name: me.name, text }, true);
    conn.send({ t: 'chat', id, text });
  }

  // ------------------------------------------------------------ party lifecycle
  async function loadSettings() {
    let s = {};
    try { s = await chrome.storage.sync.get(['server', 'name']); } catch (_) { /* extension reloaded; keep defaults */ }
    settings.server = normServer(s && s.server);
    settings.name = ((s && s.name) || '').slice(0, 32);
  }

  function startParty(opts) {
    leaveParty(true);
    session = { room: opts.room || randId(8), server: normServer(opts.server || settings.server), start: !!opts.start, follow: !!opts.follow };
    saveSession();
    everJoined = false; state = null; members = []; chatIds.clear(); pendingChat.clear();
    ui.mount(); ui.clearChat(); ui.open(true);
    conn.attempt = 0;
    conn.connect();
  }

  function leaveParty(quiet) {
    if (!session) return;
    conn.close();
    session = null; state = null; saveSession();
    setBlocked(false);
    if (video) setRate(1);
    ui.unmount();
    if (!quiet) ui.toast('Left the party');
  }

  const inviteLink = () => (session ? session.server + '/r/' + session.room : null);

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg && msg.__ts === 'up') { onFrameMessage(msg.frameId, msg.msg); return false; }
    if (!msg || !msg.cmd) return false;
    (async () => {
      await loadSettings();
      if (!session && !video) {
        // Ask embedded frames whether they have a video before answering "no video here".
        activateFrames();
        await new Promise((r) => setTimeout(r, 700));
        bindVideo(findVideo());
      }
      if (msg.cmd === 'start') startParty({ start: true, server: msg.server });
      else if (msg.cmd === 'join') startParty({ room: msg.room, server: msg.server, follow: true });
      else if (msg.cmd === 'leave') leaveParty();
      else if (msg.cmd === 'rename' && session && msg.name) conn.send({ t: 'rename', name: msg.name });
      reply({
        active: !!session, room: session && session.room, server: session && session.server,
        invite: inviteLink(), hasVideo: !!(video || findVideo()), connected: conn.joined,
      });
    })();
    return true;
  });

  // ------------------------------------------------------------ sidebar UI (shadow DOM)
  const ui = (() => {
    let host = null, root = null, isOpen = true, toastTimer = null;
    const $ = (sel) => root && root.querySelector(sel);
    const CSS = `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
      .wrap { position: fixed; top: 0; right: 0; height: 100vh; z-index: 2147483647; display: flex; align-items: flex-start; pointer-events: none; }
      .tab { pointer-events: auto; margin-top: 30vh; background: #4d6ef0; color: #fff; border: 0; border-radius: 10px 0 0 10px; padding: 10px 8px; cursor: pointer; font-size: 15px; box-shadow: 0 4px 16px rgba(0,0,0,.4); }
      .panel { pointer-events: auto; width: 300px; height: 100vh; background: rgba(17,19,24,.96); color: #e8eaf0; border-left: 1px solid #2a2f3a; display: flex; flex-direction: column; font-size: 14px; }
      .panel[hidden] { display: none; }
      .hd { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #2a2f3a; }
      .hd b { flex: 1; font-size: 15px; }
      button { font: inherit; color: inherit; background: #1f232c; border: 1px solid #2a2f3a; border-radius: 8px; padding: 6px 10px; cursor: pointer; }
      button:hover { border-color: #6c8cff; }
      button.primary { background: #4d6ef0; border-color: #4d6ef0; color: #fff; }
      .st { display: flex; align-items: center; gap: 6px; padding: 8px 12px 0; font-size: 12px; color: #8a92a6; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #f5b942; }
      .st.ok .dot { background: #3ecf8e; } .st.bad .dot { background: #f2555a; }
      .sync { margin-left: auto; color: #3ecf8e; } .sync.warn { color: #f5b942; }
      .banner { margin: 10px 12px 0; padding: 10px; background: #1f232c; border: 1px solid #2a2f3a; border-radius: 8px; font-size: 13px; line-height: 1.4; }
      .banner button, .banner a { margin-top: 8px; display: inline-block; }
      .banner a { color: #fff; background: #4d6ef0; padding: 6px 10px; border-radius: 8px; text-decoration: none; }
      .unblock { margin: 10px 12px 0; }
      .h { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: #8a92a6; padding: 12px 12px 6px; }
      .mem { list-style: none; margin: 0; padding: 0 12px 8px; display: flex; flex-wrap: wrap; gap: 6px; }
      .mem li { background: #1f232c; border-radius: 999px; padding: 2px 9px; font-size: 12px; }
      .log { list-style: none; margin: 0; padding: 4px 12px; flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; border-top: 1px solid #2a2f3a; }
      .log li { line-height: 1.35; overflow-wrap: anywhere; }
      .log li.sys { color: #8a92a6; font-size: 12px; font-style: italic; }
      .log li.pending { opacity: .55; }
      .who { font-weight: 600; margin-right: 6px; }
      form { display: flex; gap: 6px; padding: 10px 12px 14px; }
      input { flex: 1; min-width: 0; font: inherit; color: #e8eaf0; background: #1f232c; border: 1px solid #2a2f3a; border-radius: 8px; padding: 8px 10px; outline: none; }
      input:focus { border-color: #6c8cff; }
      .toast { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); background: rgba(20,22,28,.94); color: #e8eaf0; border: 1px solid #2a2f3a; padding: 7px 14px; border-radius: 999px; font-size: 14px; pointer-events: none; }
      .toast[hidden] { display: none; }
    `;
    const HTML = `
      <div class="wrap">
        <button class="tab" title="Teleshare">📺 <span class="cnt">0</span></button>
        <div class="panel">
          <div class="hd"><b>📺 Teleshare</b><button class="invite" title="Copy invite link">🔗 Invite</button><button class="close" title="Hide">✕</button></div>
          <div class="st"><span class="dot"></span><span class="sttext">Connecting…</span><span class="sync"></span></div>
          <div class="banner" hidden></div>
          <button class="unblock primary" hidden>▶ Click to sync playback</button>
          <div class="h">Watching <span class="cnt">0</span></div>
          <ul class="mem"></ul>
          <ol class="log"></ol>
          <form><input maxlength="500" placeholder="Say something…" /><button type="submit">Send</button></form>
          <div style="padding:0 12px 12px"><button class="leave">Leave party</button></div>
        </div>
      </div>
      <div class="toast" hidden></div>`;

    function colorFor(id) { let h = 0; for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return `hsl(${h % 360} 70% 70%)`; }

    function placeHost() {
      if (!host) return;
      // In fullscreen only the fullscreen element is visible, so move the sidebar inside it.
      const fs = document.fullscreenElement;
      const parent = fs && fs.tagName !== 'VIDEO' ? fs : document.documentElement;
      if (host.parentNode !== parent) parent.appendChild(host);
    }
    document.addEventListener('fullscreenchange', placeHost);

    return {
      mount() {
        if (host) return;
        host = document.createElement('teleshare-sidebar');
        root = host.attachShadow({ mode: 'open' });
        root.innerHTML = `<style>${CSS}</style>${HTML}`;
        // Keep typing in our chat box from triggering the site's keyboard shortcuts.
        for (const t of ['keydown', 'keyup', 'keypress']) host.addEventListener(t, (e) => e.stopPropagation());
        $('.tab').onclick = () => this.open(true);
        $('.close').onclick = () => this.open(false);
        $('.leave').onclick = () => leaveParty();
        $('.unblock').onclick = () => { setBlocked(false); if (video) { seekTo(expected()); tryPlay(); } };
        $('.invite').onclick = async () => {
          const link = inviteLink();
          try { await navigator.clipboard.writeText(link); this.toast('Invite link copied'); }
          catch (_) { window.prompt('Copy this invite link:', link); }
        };
        $('form').onsubmit = (e) => {
          e.preventDefault();
          const t = $('input').value.trim();
          if (t) { sendChat(t); $('input').value = ''; }
        };
        placeHost();
        this.open(isOpen);
      },
      unmount() { if (host) host.remove(); host = root = null; },
      open(b) { isOpen = b; if (!root) return; $('.panel').hidden = !b; $('.tab').hidden = b; },
      status(kind, text) {
        if (!root) return;
        $('.st').className = 'st' + (kind === 'ok' ? ' ok' : kind === 'bad' ? ' bad' : '');
        $('.sttext').textContent = text;
      },
      banner(text, action, href) {
        if (!root) return;
        const b = $('.banner');
        b.hidden = !text; b.textContent = '';
        if (!text) return;
        b.append(document.createTextNode(text));
        if (action === 'here' || (action === 'open' && video)) {
          const btn = document.createElement('button');
          btn.className = 'primary'; btn.textContent = 'Bring everyone here'; btn.onclick = bringEveryoneHere;
          b.append(document.createElement('br'), btn);
        }
        if (action === 'open' && href) {
          const a = document.createElement('a');
          a.href = href; a.textContent = 'Go there'; a.target = '_self';
          b.append(document.createElement('br'), a);
        }
      },
      refresh() {
        if (!root) return;
        $('.unblock').hidden = !blocked;
        if (session && conn.joined) followMedia();
      },
      syncLabel() {
        if (!root) return;
        const el = $('.sync');
        if (!state || !roomMatchesPage() || !state.playing || !video) { el.textContent = ''; return; }
        if (blocked) { el.textContent = 'not playing'; el.className = 'sync warn'; }
        else if (Math.abs(lastDrift) < 0.3) { el.textContent = 'in sync'; el.className = 'sync'; }
        else { el.textContent = (lastDrift > 0 ? '+' : '−') + Math.abs(lastDrift).toFixed(1) + 's'; el.className = 'sync warn'; }
      },
      members() {
        if (!root) return;
        const ul = $('.mem'); ul.textContent = '';
        for (const m of members) {
          const li = document.createElement('li');
          li.textContent = m.name + (m.id === me.id ? ' (you)' : '');
          li.style.color = colorFor(m.id);
          ul.appendChild(li);
        }
        for (const c of root.querySelectorAll('.cnt')) c.textContent = String(members.length);
      },
      chatItem(id) { return root && [...root.querySelectorAll('.log li')].find((li) => li.dataset.id === id); },
      clearChat() { if (root) $('.log').textContent = ''; },
      chat(msg, pending) {
        if (!root) return;
        const log = $('.log');
        const near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
        const li = document.createElement('li');
        li.dataset.id = msg.id;
        if (msg.system) { li.className = 'sys'; li.textContent = msg.text; }
        else {
          if (pending) li.className = 'pending';
          const who = document.createElement('span');
          who.className = 'who'; who.textContent = msg.name; who.style.color = colorFor(msg.from);
          li.append(who, document.createTextNode(msg.text));
        }
        log.appendChild(li);
        while (log.children.length > 300) log.firstChild.remove();
        if (near || pending) log.scrollTop = log.scrollHeight;
        if (!isOpen && !msg.system && !pending) this.toast(`${msg.name}: ${msg.text.slice(0, 80)}`);
      },
      toast(text) {
        if (!root) return;
        const t = $('.toast');
        t.textContent = text; t.hidden = false;
        clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3000);
      },
    };
  })();

  // ------------------------------------------------------------ boot
  (async () => {
    await loadSettings();
    identity = pageIdentity();
    // Invite links look like https://site/watch/123#teleshare=ROOM&server=https%3A%2F%2Fserver
    const hash = new URLSearchParams(location.hash.slice(1).replace(/^[^?]*\?(?=.*teleshare=)/, ''));
    const fromHash = hash.get('teleshare');
    if (fromHash && /^[A-Za-z0-9_-]{3,32}$/.test(fromHash)) {
      history.replaceState(history.state, '', cleanUrl()); // keep the site's own router happy
      startParty({ room: fromHash, server: hash.get('server') || settings.server, follow: true });
      return;
    }
    const saved = safe(() => JSON.parse(sessionStorage.getItem(SESSION_KEY)));
    if (saved && saved.room) { startParty({ room: saved.room, server: saved.server }); everJoined = true; } // a reload is a rejoin
  })();
  // ------------------------------------------------------------ embedded-frame agent
  // ------------------------------------------------------------ choosing the video
  // Used by the top page and by embedded frames. Ranks every <video> big enough to be a
  // player (not a thumbnail preview): first by whether it has something loaded, then by
  // whether it's actually visible, then on screen, then size. An empty or hidden <video>
  // only wins when there's nothing better.
  function rankVideo(v) {
    const r = v.getBoundingClientRect();
    if (r.width <= 120 || r.height <= 80) return null;
    const hasSource = v.readyState > 0 || !!v.srcObject || (!!v.currentSrc && !v.error) ||
      (Number.isFinite(v.duration) && v.duration > 0);
    let visible = true;
    try {
      if (typeof v.checkVisibility === 'function') {
        visible = v.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
      } else {
        const cs = getComputedStyle(v);
        visible = cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity) > 0;
      }
    } catch (_) { /* keep visible */ }
    const onScreen = r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
    return { tier: (hasSource ? 4 : 0) + (visible ? 2 : 0) + (onScreen ? 1 : 0), area: r.width * r.height, playing: !v.paused };
  }
  function betterRank(a, b) {
    if (a.tier !== b.tier) return a.tier > b.tier;
    // Two players about the same size (e.g. stacked on top of each other): the playing one.
    if (Math.abs(a.area - b.area) <= 0.05 * Math.max(a.area, b.area) && a.playing !== b.playing) return a.playing;
    return a.area > b.area;
  }
  // Some players put their <video> inside a web component's shadow root, where a normal
  // querySelectorAll can't see it. Extensions can look inside both open and closed ones.
  function shadowVideos(root, out, depth) {
    if (depth > 8) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.nextNode(); el; el = walker.nextNode()) {
      let sr = el.shadowRoot;
      if (!sr && el.localName.includes('-')) {
        try { sr = chrome.dom && chrome.dom.openOrClosedShadowRoot ? chrome.dom.openOrClosedShadowRoot(el) : null; } catch (_) { sr = null; }
      }
      if (!sr) continue;
      for (const v of sr.querySelectorAll('video')) out.push(v);
      shadowVideos(sr, out, depth + 1);
    }
  }
  function pickVideo() {
    const pick = (list) => {
      let best = null, bestRank = null;
      for (const v of list) {
        const rank = rankVideo(v);
        if (rank && (!bestRank || betterRank(rank, bestRank))) { best = v; bestRank = rank; }
      }
      return best ? { v: best, rank: bestRank, area: bestRank.area } : null;
    };
    const light = pick(document.querySelectorAll('video'));
    // Only walk shadow roots (slower) when the page's own videos aren't a clear winner.
    if (light && light.rank.tier === 7) return light;
    // The walk is cached for 2 s; a removed video just ranks as null afterwards.
    // (Kept on the function because frames return before the top page's code runs.)
    const c = pickVideo.cache || (pickVideo.cache = { at: 0, list: [] });
    if (Date.now() - c.at > 2000) { c.list = []; shadowVideos(document, c.list, 0); c.at = Date.now(); }
    const deep = c.list;
    if (!deep.length) return light;
    const shadow = pick(deep);
    if (!light) return shadow;
    return shadow && betterRank(shadow.rank, light.rank) ? shadow : light;
  }

  // Runs inside iframes. Reports this frame's main video to the top page (through the
  // extension's background worker, so the page itself can't forge these messages) and
  // carries out play/pause/seek commands. It only talks while the top page is in a party.
  function runFrameAgent() {
    let activeUntil = 0, lastUserInput = 0, bound = null;
    const vids = new WeakMap();
    for (const type of ['pointerdown', 'pointerup', 'keydown', 'click']) {
      window.addEventListener(type, (e) => { if (e.isTrusted) lastUserInput = Date.now(); }, true);
    }
    const recently = (ms) => Date.now() - lastUserInput < ms;
    const up = (msg) => { try { chrome.runtime.sendMessage({ __ts: 'up', msg }).catch(() => {}); } catch (_) { activeUntil = 0; } };
    const vidOf = (v) => { if (!vids.has(v)) vids.set(v, Math.random().toString(36).slice(2, 10)); return vids.get(v); };

    function snapOf(v) {
      const rank = rankVideo(v) || { tier: 0, area: 0, playing: !v.paused };
      return { vid: vidOf(v), t: v.currentTime, paused: v.paused, ended: v.ended, seeking: v.seeking,
        duration: Number.isFinite(v.duration) ? v.duration : 0, readyState: v.readyState, rate: v.playbackRate,
        area: rank.area, rank };
    }
    function report() {
      if (Date.now() > activeUntil) return;
      const p = pickVideo();
      if (!p) return;
      bind(p.v);
      up({ type: 'snap', snap: snapOf(p.v) });
    }
    function bind(v) {
      if (bound === v) return;
      bound = v;
      const send = (name, user) => {
        if (bound !== v || Date.now() > activeUntil) return;
        up({ type: 'event', name, vid: vidOf(v), user, snap: snapOf(v) });
      };
      v.addEventListener('play', () => send('play', recently(1500)));
      v.addEventListener('pause', () => send('pause', recently(1500)));
      v.addEventListener('seeked', () => send('seeked', recently(3000)));
      v.addEventListener('ended', () => send('ended', false));
    }
    chrome.runtime.onMessage.addListener((m) => {
      if (!m || m.__ts !== 'down') return false;
      const msg = m.msg || {};
      if (msg.type === 'activate') { const was = Date.now() <= activeUntil; activeUntil = Date.now() + 4000; if (!was) report(); return false; }
      if (msg.type !== 'cmd' || !bound || vidOf(bound) !== msg.vid) return false;
      const v = bound;
      if (msg.cmd === 'play') {
        let p; try { p = v.play(); } catch (_) { p = null; }
        if (p && p.then) p.then(() => up({ type: 'played', blocked: false }), (e) => up({ type: 'played', blocked: !!(e && e.name === 'NotAllowedError') }));
        else up({ type: 'played', blocked: false });
      } else if (msg.cmd === 'pause') v.pause();
      else if (msg.cmd === 'seek' && Number.isFinite(msg.t)) v.currentTime = msg.t;
      else if (msg.cmd === 'rate' && Number.isFinite(msg.r)) { try { v.playbackRate = msg.r; } catch (_) { /* ignore */ } }
      setTimeout(report, 50);
      return false;
    });
    setInterval(report, 250);
  }
})();
