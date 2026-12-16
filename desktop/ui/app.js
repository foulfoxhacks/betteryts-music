// BetterYTS Music desktop client. Every call goes to the shared Rust core (core_call), exactly like
// the Android app's Core.call. Elements are built with textContent, never innerHTML, so titles from
// the network can't inject markup. Rule for this file: no control is decoration. Anything that
// isn't built yet is shown with a "Planned" label and does nothing.
'use strict';

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const listen = (ev, fn) => window.__TAURI__.event.listen(ev, fn);
const APP_VERSION = 'desktop-0.11.0';

async function core(method, args = {}) {
  const reply = JSON.parse(await invoke('core_call', { method, args: JSON.stringify(args) }));
  if (!reply.ok) { const e = new Error(reply.error || 'Something went wrong'); e.code = reply.code; e.retryable = reply.retryable; throw e; }
  return reply.data;
}

// ---------- tiny DOM helpers ----------
const $ = (id) => document.getElementById(id);
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k === 'style') n.style.cssText = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined && c !== false) n.append(c);
  return n;
}
let toastTimer;
function toast(msg, ms = 2800) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms); }
const fail = (e) => toast(e?.message || String(e));
const art = (t) => t?.thumbnail || (t?.id ? `https://i.ytimg.com/vi/${encodeURIComponent(t.id)}/mqdefault.jpg` : 'logo.png');
const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
const today = () => { const d = new Date(); return Math.floor((d - d.getTimezoneOffset() * 60000) / 86400000); };
const ago = (ms) => { const s = (Date.now() - ms) / 1000; if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)} min ago`; if (s < 86400) return `${Math.floor(s / 3600)} h ago`; return `${Math.floor(s / 86400)} d ago`; };
const copy = (text, what = 'Copied') => navigator.clipboard.writeText(text).then(() => toast(what), () => toast('Couldn\'t reach the clipboard'));
const openLink = (url) => invoke('open_link', { url }).catch(fail);
const planned = (text = 'Planned') => el('span', { class: 'planned', text });

// ---------- state ----------
let library = { favorites: [], history: [], playlists: [], disliked: [], searches: [], followed: [], smart: [], pinned: [] };
let queue = { tracks: [], position: -1, current: null, shuffle: false, repeat: 'off' };
let station = null;
let settings = { plugins: [], themes: [], sponsorCatalog: [], sponsorCategories: [], hiddenChannels: [], hiddenWords: [], scrobbling: false, theme: 'betteryts' };
let prefs = {};
try { prefs = JSON.parse(localStorage.getItem('prefs') || '{}') || {}; } catch (e) { prefs = {}; }
const savePrefs = () => { try { localStorage.setItem('prefs', JSON.stringify(prefs)); } catch (e) { /* private mode */ } };
const isFav = (id) => library.favorites.some((t) => t.id === id);
const isDisliked = (id) => (library.disliked || []).some((t) => t.id === id);
const isFollowed = (id) => (library.followed || []).some((a) => a.id === id);
const pluginOn = (id) => !!settings.plugins.find((p) => p.id === id)?.active;
const cache = new Map(); // per-session cache for API shelves, so Back is instant
async function cached(key, fn, ttl = 600_000) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn(); cache.set(key, { at: Date.now(), value }); return value;
}

// ---------- modal / prompt / confirm / context menu ----------
function modal(build) {
  const box = $('modal'), dlg = box.querySelector('.dialog');
  return new Promise((resolve) => {
    const close = (v) => { box.hidden = true; dlg.replaceChildren(); document.removeEventListener('keydown', esc, true); resolve(v); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(undefined); } };
    document.addEventListener('keydown', esc, true);
    dlg.replaceChildren(...[build(close)].flat());
    box.hidden = false;
    box.onclick = (e) => { if (e.target === box) close(undefined); };
    setTimeout(() => dlg.querySelector('input, button.primary')?.focus(), 0);
  });
}
const ask = (title, placeholder = '', value = '') => modal((close) => {
  const input = el('input', { type: 'text', placeholder, value, style: 'width:100%' });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && input.value.trim()) close(input.value.trim()); });
  return [el('h2', { text: title }), input, el('div', { class: 'row', style: 'margin-top:14px;justify-content:flex-end' }, el('button', { text: 'Cancel', onclick: () => close(undefined) }), el('button', { class: 'primary', text: 'OK', onclick: () => input.value.trim() && close(input.value.trim()) }))];
});
const confirmBox = (title, text, yes = 'OK', no = 'Cancel') => modal((close) => [el('h2', { text: title }), el('p', { class: 'muted', text }), el('div', { class: 'row', style: 'justify-content:flex-end' }, el('button', { text: no, onclick: () => close(false) }), el('button', { class: 'primary', text: yes, onclick: () => close(true) }))]);

function showCtx(x, y, items) {
  const m = $('ctx');
  m.replaceChildren(...items.filter(Boolean).map((i) => i === '-' ? el('hr') : el('button', { text: i.label, disabled: i.disabled, onclick: () => { hideCtx(); i.fn(); } })));
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`; m.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
}
function hideCtx() { $('ctx').hidden = true; }
document.addEventListener('click', (e) => { if (!$('ctx').contains(e.target)) hideCtx(); });
// Thumbnails that fail to load fall back to the logo instead of a broken-image icon.
// Broken artwork falls back to the logo. Reused <img>s (the player bar) get a new src per song, so check the URL, not a one-time flag.
const LOGO_URL = new URL('logo.png', location.href).href;
document.addEventListener('error', (e) => { const t = e.target; if (t.tagName === 'IMG' && t.src !== LOGO_URL) t.src = 'logo.png'; }, true);
window.addEventListener('blur', hideCtx);

// ---------- YouTube player (official IFrame API; always visible, at least 200×200) ----------
let yt = null, ytReady = false, pendingLoad = null, playing = false, duration = 0, position = 0, endedFor = null;
let segments = [], listened = 0, listenStart = 0, listenFor = null, sleepAt = 0, sleepEndOfSong = false;
const failedTracks = new Set();
let loadEpoch = 0, recordedEpoch = -1;
// Error recovery (rules in player-errors.js): retries for the current song, songs in a row that
// failed, and the player's own start-up.
let errorAttempt = 0, failStreak = 0, playerStarts = 0, playerTimer = 0, playerFailed = false;
// YouTube often reports one failure twice; only the first report for each load counts.
let erroredEpoch = -1, loadAutoplay = false;
const PE = window.PlayerErrors;

function startPlayer() {
  playerStarts++; playerFailed = false; ytReady = false;
  clearTimeout(playerTimer);
  playerTimer = setTimeout(() => playerStartFailed(), PE.INIT_TIMEOUT_MS);
  if (window.YT?.Player) { createPlayer(); return; }
  document.getElementById('yt-api')?.remove();
  const s = document.createElement('script');
  s.id = 'yt-api'; s.src = 'https://www.youtube.com/iframe_api';
  s.onerror = () => playerStartFailed();
  document.head.append(s);
}
function playerStartFailed() {
  if (ytReady || playerFailed) return;
  clearTimeout(playerTimer);
  playerFailed = true;
  if (playerStarts < PE.INIT_ATTEMPTS) { setTimeout(() => { if (!ytReady) startPlayer(); }, 3000); return; }
  toast(PE.describe(PE.INIT_FAILED), 8000);
}
function createPlayer() {
  // A player that never became ready is replaced, not reused.
  try { yt?.destroy?.(); } catch (e) { /* already gone */ }
  document.querySelector('.video-frame').replaceChildren(el('div', { id: 'yt' }));
  yt = new YT.Player('yt', {
    host: 'https://www.youtube-nocookie.com',
    width: '100%', height: '100%',
    playerVars: { playsinline: 1, rel: 0, iv_load_policy: 3, origin: location.origin },
    events: {
      onReady: () => {
        clearTimeout(playerTimer);
        ytReady = true; playerFailed = false; playerStarts = 0;
        applyVolume();
        if (pendingLoad) { load(...pendingLoad); pendingLoad = null; }
      },
      onStateChange: (e) => {
        playing = e.data === 1 || e.data === 3;
        $('play').textContent = playing ? '⏸' : '▶'; $('play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
        if (e.data === 1) { errorAttempt = 0; endedFor = null; yt.setPlaybackRate(Number($('speed').value)); onStarted(); }
        if (e.data === 0) onEnded();
        pushMedia();
      },
      onError: (e) => onPlayerError(Number(e?.data)),
    },
  });
}
window.onYouTubeIframeAPIReady = createPlayer;
setInterval(tick, 500);
startPlayer();

function onPlayerError(code) {
  const id = queue.current?.id, epoch = loadEpoch;
  // A late error from a song we've already moved past mustn't touch the new one.
  const showing = yt?.getVideoData?.()?.video_id;
  if (!id || (showing && showing !== id)) return;
  if (erroredEpoch === epoch) return;
  erroredEpoch = epoch;
  playing = false; $('play').textContent = '▶'; $('play').setAttribute('aria-label', 'Play');
  const kind = PE.classify(code);
  if (kind !== 'player' && lan?.role !== 'member' && (kind === 'song' || errorAttempt >= PE.MAX_RETRIES)) failedTracks.add(id);
  const d = PE.decide({
    code, attempt: errorAttempt, consecutive: failStreak,
    allFailed: queue.tracks.length > 0 && queue.tracks.every((t) => failedTracks.has(t.id)),
    member: lan?.role === 'member',
  });
  console.warn(`player error ${code} for ${id}: ${d.action}`);
  // A song restored paused at launch only moves on when someone presses Play or Next.
  if (d.action === 'skip' && !loadAutoplay) { toast(`${PE.describe(code)} Press Next to skip it.`, 5000); return; }
  toast(d.text, d.action === 'stop' ? 8000 : 3500);
  if (d.action === 'retry') {
    errorAttempt++;
    const at = Math.floor(position);
    const auto = loadAutoplay; // a paused song stays paused when it's retried
    setTimeout(() => { if (epoch === loadEpoch && id === queue.current?.id) load(id, auto, at, true); }, 2000);
  } else if (d.action === 'skip') {
    failStreak++;
    setTimeout(() => { if (epoch === loadEpoch && id === queue.current?.id) next(true, false); }, 1500);
  } else if (d.action === 'stop' && kind !== 'player') failStreak = 0; // pressing Play or Next starts counting again
}

function load(id, autoplay = true, start = 0, retry = false) {
  loadEpoch++;
  endedFor = null; loadAutoplay = autoplay;
  if (!retry) errorAttempt = 0;
  if (!ytReady) {
    pendingLoad = [id, autoplay, start, retry];
    if (playerFailed && playerStarts >= PE.INIT_ATTEMPTS) { playerStarts = 0; startPlayer(); }
    return;
  }
  if (autoplay) yt.loadVideoById({ videoId: id, startSeconds: start }); else yt.cueVideoById({ videoId: id, startSeconds: start });
}
let lastSave = 0;
function tick() {
  if (!ytReady || !yt.getCurrentTime) return;
  position = yt.getCurrentTime() || 0; duration = yt.getDuration() || 0;
  $('pos').textContent = fmt(position); $('dur').textContent = fmt(duration);
  if (!seeking && duration > 0) $('seek').value = String(Math.round(position / duration * 1000));
  if (playing) listened += 0.5;
  // SponsorBlock: jump over the parts of music videos that aren't music.
  if (playing && segments.length && lan?.role !== 'member') {
    const s = segments.find((g) => position >= g.start && position < g.end - 0.5);
    if (s) { yt.seekTo(s.end, true); toast(`Skipped: ${categoryName(s.category)}`); }
  }
  highlightLyrics();
  if (sleepAt && Date.now() >= sleepAt) { sleepAt = 0; if (playing) yt.pauseVideo(); toast('Sleep timer: paused'); }
  // Persistent playback: remember where we are, so the next launch picks up here.
  if (queue.current && Date.now() - lastSave > 4000) { lastSave = Date.now(); prefs.resume = { id: queue.current.id, pos: Math.floor(position) }; savePrefs(); }
}
const categoryName = (id) => settings.sponsorCatalog.find((c) => c.id === id)?.name || 'non-music part';
let seeking = false;
$('seek').addEventListener('input', () => { seeking = true; });
$('seek').addEventListener('change', () => { seekTo(Number($('seek').value) / 1000 * duration); seeking = false; });
function seekTo(to) {
  if (lan?.role === 'member') lanSend({ type: 'seek', position: to });
  else if (ytReady && duration) { if (lan?.role === 'host') lanSend({ type: 'seek', position: to }, 60); yt.seekTo(to, true); }
  discordKey = ''; setTimeout(pushExtras, 700); // Discord's progress bar follows the seek
}

// Exponential volume: the slider's position cubed, for fine control at low volume.
function applyVolume() {
  const s = Number($('vol').value) / 1000, v = prefs.linearVolume ? s * 100 : s * s * s * 100;
  $('volText').textContent = `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;
  if (ytReady) yt.setVolume(v);
  prefs.vol = $('vol').value; savePrefs();
}
const nudgeVolume = (d) => { $('vol').value = String(Math.max(0, Math.min(1000, Number($('vol').value) + d))); applyVolume(); };
$('vol').value = prefs.vol ?? 1000;
$('vol').addEventListener('input', applyVolume);
// Precise volume: the mouse wheel over the volume control or the player bar moves it 1% (Shift: 0.2%).
for (const target of [$('vol').parentNode, $('bar')]) target.addEventListener('wheel', (e) => { e.preventDefault(); nudgeVolume((e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 2 : 10)); }, { passive: false });
$('speed').value = prefs.speed || '1';
$('speed').addEventListener('change', () => { prefs.speed = $('speed').value; savePrefs(); if (ytReady) yt.setPlaybackRate(Number($('speed').value)); });

// ---------- queue and playback ----------
function saveQueue() {
  try {
    if (!queue.tracks.length) localStorage.removeItem('playQueue');
    else {
      const { tracks, position, repeat, shuffle, originalOrder } = queue;
      localStorage.setItem('playQueue', JSON.stringify({ tracks, position, repeat, shuffle, originalOrder }));
    }
  } catch (e) { /* storage may be unavailable */ }
}
async function setQueue(q) { queue = q; saveQueue(); renderNow(); renderRight(); if (route.view === 'queue') render(); topUp(); }
async function playList(tracks, start = 0, shuffle = false) {
  tracks = tracks.filter((t) => t && t.id);
  if (!tracks.length) { toast('Nothing to play'); return; }
  failedTracks.clear(); failStreak = 0;
  const request = ++radioRequest, stop = station || pendingRadio !== null;
  pendingRadio = request;
  waitingForRadio = null;
  try {
    if (stop) await core('station.stop');
    if (request !== radioRequest) return;
    const q = await core('queue.set', { tracks, start, shuffle });
    if (request !== radioRequest) return;
    station = null;
    pendingRadio = null;
    await setQueue(q);
    if (request === radioRequest) playCurrent();
  } catch (e) { if (request === radioRequest) fail(e); }
  finally { if (pendingRadio === request) pendingRadio = null; }
}
function flushListen() {
  const t = listenFor;
  if (!t || listened < 1) return;
  const secs = Math.round(listened);
  core('library.listened', { id: t.id, seconds: secs }).catch(() => {});
  if (settings.scrobbling) core('scrobble.listen', { track: t, listened: secs, startedAt: listenStart }).catch(() => {});
  listened = 0; listenFor = null;
}
function playCurrent(start = 0) {
  const t = queue.current;
  if (!t) return;
  flushListen(); segments = [];
  if (lan?.role === 'host') {
    // Everyone cues the song, then starts it together.
    load(t.id, false); loadAutoplay = true; // cued for everyone, started together below
    lanSend({ type: 'custom', data: JSON.stringify({ title: t.title, artist: t.artist }) }, 0);
    lanSend({ type: 'load', id: t.id, position: 0 }, 0);
    lanSend({ type: 'play', position: 0 }, 700);
    const epoch = loadEpoch;
    setTimeout(() => { if (epoch === loadEpoch && ytReady && lan?.role === 'host') yt.playVideo(); }, 700);
  } else load(t.id, true, start);
  renderNow(); renderRight(); renderSideRecent();
}
let nextChain = Promise.resolve();
function next(user = true, feedback = user) {
  const run = nextChain.then(() => nextNow(user, feedback));
  nextChain = run.catch(() => {});
  return run;
}
async function nextNow(user, feedback) {
  if (lan?.role === 'member') return;
  if (!user && sleepEndOfSong) { sleepEndOfSong = false; toast('Sleep timer: stopped at the end of the song'); return; }
  try {
    if (feedback && station && queue.current && position < 30) core('station.feedback', { track: queue.current, kind: 'skip' }).catch(() => {});
    const q = await core('queue.next', { user }); await setQueue(q);
    if (!q.ended) playCurrent();
    else if (!user && pendingRadio !== null) waitingForRadio = q.current?.id;
    else toast('End of the queue');
  } catch (e) { fail(e); }
}
async function previous() {
  if (position > 4 && ytReady) { seekTo(0); return; }
  if (lan?.role === 'member') return;
  try { await setQueue(await core('queue.previous')); playCurrent(); } catch (e) { fail(e); }
}
function togglePlay() {
  if (!ytReady) {
    if (playerFailed) { playerStarts = 0; startPlayer(); toast('Starting the player again…'); } else toast('The player is still loading');
    return;
  }
  if (lan?.role === 'member') { lanSend({ type: playing ? 'pause' : 'play', position }); return; }
  if (!queue.current) { toast('Pick something to play first'); return; }
  // After a failure, Play means "try this song again": load it afresh.
  if (erroredEpoch === loadEpoch && lan?.role !== 'host') { failStreak = 0; load(queue.current.id, true, Math.floor(position)); return; }
  if (lan?.role === 'host') { const play = !playing; lanSend({ type: play ? 'play' : 'pause', position }); setTimeout(() => (play ? yt.playVideo() : yt.pauseVideo()), 150); return; }
  if (yt.getPlayerState?.() === 5 || yt.getPlayerState?.() === -1) { yt.playVideo(); return; }
  playing ? yt.pauseVideo() : yt.playVideo();
}
async function onStarted() {
  const t = queue.current; if (!t) return;
  if (lan?.role === 'member' || recordedEpoch === loadEpoch) return;
  recordedEpoch = loadEpoch;
  failedTracks.clear(); failStreak = 0;
  if (isDisliked(t.id)) { toast('Skipped a song you disliked'); next(false); return; }
  listenFor = t; listened = 0; listenStart = Date.now();
  try { library = (await core('library.played', { track: t, hour: new Date().getHours(), day: today() })).library; renderSideRecent(); } catch (e) { /* stats are best-effort */ }
  if (station) core('station.feedback', { track: t, kind: 'played' }).catch(() => {});
  if (pluginOn('sponsorblock')) core('plugin.segments', { id: t.id }).then((s) => { if (queue.current?.id === t.id) segments = s || []; }).catch(() => {});
  if (settings.scrobbling) core('scrobble.nowPlaying', { track: t }).catch(() => {});
  if (rtab === 'lyrics' || route.view === 'lyrics') loadLyrics(t);
  ccFor = null; ccTrack = null;
  if (prefs.captionsDefault) setTimeout(() => autoCaptions(t.id), 1500);
  scheduleSync();
}
// endedFor drops duplicate 'ended' events; it clears on load and whenever playback starts again (Play after the end replays without a load).
function onEnded() { if (lan?.role === 'member') return; const id = queue.current?.id; if (!id || endedFor === id) return; endedFor = id; next(false); }

// Autoplay: with 3 or fewer songs left, the station (or a new one from this song) adds more.
let radioRequest = 0, pendingRadio = null, waitingForRadio = null;
async function topUp() {
  const { current: cur, generation } = queue;
  if (!cur || pendingRadio !== null || lan?.role === 'member' || (!station && (prefs.autoplay === false || !pluginOn('radio'))) || queue.repeat !== 'off' || queue.tracks.length - 1 - queue.position > 3) return;
  const request = radioRequest;
  pendingRadio = request;
  try {
    const page = station ? await core('station.more') : await core('station.start', { kind: 'track', id: cur.id, title: cur.title, art: art(cur) });
    if (request !== radioRequest || generation !== queue.generation || lan?.role === 'member') return;
    station = page.station;
    const have = new Set(queue.tracks.map((t) => t.id));
    const fresh = page.tracks.filter((t) => !t.live && !have.has(t.id) && have.add(t.id));
    if (fresh.length) {
      const q = await core('queue.addAll', { tracks: fresh, expectedGeneration: generation });
      if (request !== radioRequest) return;
      queue = q; saveQueue(); renderNow(); renderRight();
      if (waitingForRadio === q.current?.id && q.position + 1 < q.tracks.length) {
        waitingForRadio = null;
        pendingRadio = null;
        await next(false);
      }
    }
  } catch (e) { /* radio is optional */ }
  finally { if (pendingRadio === request) pendingRadio = null; }
}

async function replaceStation(method, args, seed) {
  if (lan?.role === 'member') return;
  const request = ++radioRequest;
  pendingRadio = request;
  waitingForRadio = null;
  try {
    toast('Starting radio…');
    const page = await core(method, args);
    if (request !== radioRequest) return;
    const have = new Set(seed ? [seed.id] : []);
    const fresh = page.tracks.filter((t) => !t.live && !have.has(t.id) && have.add(t.id));
    if (!fresh.length) { toast('Radio found no new songs'); return; }
    const keepPlaying = seed?.id === queue.current?.id && playing;
    const q = await core('queue.set', { tracks: seed ? [seed, ...fresh] : fresh, start: 0, radio: true });
    if (request !== radioRequest) return;
    station = page.station;
    failedTracks.clear();
    await setQueue(q);
    if (!keepPlaying && request === radioRequest) playCurrent();
    toast(`Radio: ${station?.seed.title || args.title || 'Station'}`);
  } catch (e) { if (request === radioRequest) fail(e); }
  finally { if (pendingRadio === request) pendingRadio = null; }
}
const startStation = (kind, id, title, image, seed, tracks) => replaceStation('station.start', { kind, id, title, art: image, tracks }, seed);
const resumeStation = (id) => replaceStation('station.resume', { id });
const queueOp = (method, args, msg) => core(method, args).then((q) => { setQueue(q); if (msg) toast(msg); }).catch(fail);
// Removing the song that's playing moves on to the next one (same play/pause state); removing the last one stops.
// Decided by position, not video ID: the queue can hold the same song twice.
async function removeFromQueue(i) {
  const wasCurrent = i === queue.position, wasLast = i === queue.tracks.length - 1;
  let q;
  try { q = await core('queue.remove', { position: i }); } catch (e) { fail(e); return; }
  await setQueue(q);
  if (!wasCurrent || lan?.role === 'member') return;
  if (playing && queue.current && !wasLast) { playCurrent(); return; }
  flushListen(); segments = [];
  playing = false;
  if (!queue.current) {
    loadEpoch++; pendingLoad = null; // nothing left: no queued start, and late callbacks are stale
    if (ytReady) yt.stopVideo();
    if (lan?.role === 'host') lanSend({ type: 'stop', position: 0 }, 0);
    renderNow(); renderRight(); return;
  }
  const t = queue.current;
  if (ytReady) yt.stopVideo();
  load(t.id, false);
  if (lan?.role === 'host') { lanSend({ type: 'custom', data: JSON.stringify({ title: t.title, artist: t.artist }) }, 0); lanSend({ type: 'load', id: t.id, position: 0 }, 0); }
  renderNow(); renderRight();
}

// ---------- library actions ----------
async function libOp(method, args, msg) {
  try { const r = await core(method, args); library = r.library; scheduleSync(); renderNow(); renderSide(); if (msg) toast(typeof msg === 'function' ? msg(r.result) : msg); return r.result; } catch (e) { fail(e); }
}
const toggleFav = (t) => libOp('library.favorite', { track: t }, (on) => on ? 'Added to Liked songs' : 'Removed from Liked songs');
async function toggleDislike(t) {
  const on = await libOp('library.dislike', { track: t }, (on) => on ? 'Disliked: stations won\'t play it' : 'Dislike removed');
  if (on && queue.current?.id === t.id && prefs.dislikeSkips !== false) next(true);
}
async function addToPlaylist(tracks) {
  tracks = [tracks].flat();
  const pick = await modal((close) => [
    el('h2', { text: tracks.length === 1 ? `Add “${tracks[0].title}” to…` : `Add ${tracks.length} songs to…` }),
    el('button', { class: 'primary', text: '+ New playlist', onclick: () => close('new') }),
    el('div', { style: 'margin-top:12px' }, library.playlists.length ? library.playlists.map((p) => el('div', { class: 'setting', style: 'cursor:pointer', onclick: () => close(p.id) }, el('b', { text: p.name }), el('span', { class: 'muted', text: `${p.tracks.length} songs` }))) : el('p', { class: 'muted', text: 'No playlists yet.' })),
  ]);
  if (!pick) return;
  if (pick === 'new') {
    const name = await ask('New playlist', 'Playlist name'); if (!name) return;
    await libOp('library.createPlaylist', { name, tracks }, `Created “${name}”`);
  } else await libOp('library.addManyToPlaylist', { id: pick, tracks }, 'Added to playlist');
}
async function newPlaylist() {
  const name = await ask('New playlist', 'Playlist name'); if (!name) return;
  const before = new Set(library.playlists.map((p) => p.id));
  await libOp('library.createPlaylist', { name }, `Created “${name}”`);
  const made = library.playlists.find((p) => !before.has(p.id));
  if (made) go('userPlaylist', made.id);
}
async function shareTrack(t) {
  const url = `https://music.youtube.com/watch?v=${encodeURIComponent(t.id)}`;
  try { copy(await core('share.clean', { text: url }), 'Link copied'); } catch (e) { copy(url, 'Link copied'); }
}
function trackMenu(t, extra = []) {
  return [
    { label: '▶ Play', fn: () => playList([t]) },
    { label: 'Play next', fn: () => queueOp('queue.playNext', { track: t }, `Playing next: ${t.title}`) },
    { label: 'Add to queue', fn: () => queueOp('queue.add', { track: t }, 'Added to queue') },
    { label: 'Start radio', fn: () => startStation('track', t.id, t.title, art(t), t) },
    '-',
    { label: isFav(t.id) ? '♥ Remove from Liked songs' : '♡ Like', fn: () => toggleFav(t) },
    { label: isDisliked(t.id) ? 'Remove dislike' : 'Dislike (never play in stations)', fn: () => toggleDislike(t) },
    { label: 'Add to playlist…', fn: () => addToPlaylist(t) },
    '-',
    t.artistId ? { label: `Go to ${t.artist}`, fn: () => go('artist', t.artistId) } : null,
    { label: 'Copy link', fn: () => shareTrack(t) },
    { label: 'Open in YouTube Music', fn: () => openLink(`https://music.youtube.com/watch?v=${encodeURIComponent(t.id)}`) },
    { label: `Hide ${t.artist || 'this artist'} everywhere`, fn: async () => { if (await confirmBox('Hide artist?', `Songs by ${t.artist} won't show in search, stations or the feed. Undo in Settings › Discovery.`, 'Hide')) { try { settings = await core('settings.hideArtist', { name: t.artist, id: t.artistId }); toast('Artist hidden'); } catch (e) { fail(e); } } } },
    ...(extra.length ? ['-', ...extra] : []),
  ];
}

// ---------- shared renderers ----------
function trackTable(tracks, opts = {}) {
  const { extra, numbered = true, playAll, compact = false } = opts;
  if (!tracks.length) return empty(opts.emptyTitle || 'Nothing here yet', opts.emptyText || '');
  const play = (i) => (playAll ? playAll(i) : playList(tracks, i));
  return el('table', { class: 'tracks' + (compact ? ' compact' : '') },
    el('thead', {}, el('tr', {}, numbered ? el('th', { text: '#' }) : null, el('th', { text: 'Title' }), compact ? null : el('th', { text: 'Artist' }), el('th', { text: 'Time', style: 'text-align:right' }), el('th', {}))),
    el('tbody', {}, tracks.map((t, i) => {
      const extraItems = extra ? extra(t, i) : [];
      const row = el('tr', { class: 'track' + (queue.current?.id === t.id ? ' cur' : ''), ondblclick: () => play(i), title: 'Double-click to play · right-click for more' },
        numbered ? el('td', { class: 'num', text: String(i + 1) }) : null,
        el('td', {}, el('div', { class: 't-main' }, el('img', { src: art(t), alt: '', loading: 'lazy' }), el('div', {}, el('b', { text: t.title }), el('span', { text: compact ? t.artist : [t.plays, t.live ? 'LIVE' : null].filter(Boolean).join(' · ') })))),
        compact ? null : el('td', {}, t.artistId ? el('a', { href: '#', text: t.artist, onclick: (e) => { e.preventDefault(); e.stopPropagation(); go('artist', t.artistId); } }) : el('span', { class: 'muted', text: t.artist })),
        el('td', { class: 'dur', text: t.live ? 'LIVE' : (t.duration || (t.durationSeconds ? fmt(t.durationSeconds) : '')) }),
        el('td', { class: 'acts' },
          el('button', { text: '▶', title: 'Play', 'aria-label': `Play ${t.title}`, onclick: (e) => { e.stopPropagation(); play(i); } }),
          el('button', { text: isFav(t.id) ? '♥' : '♡', title: 'Like', 'aria-label': 'Like', onclick: (e) => { e.stopPropagation(); toggleFav(t).then(() => { e.target.textContent = isFav(t.id) ? '♥' : '♡'; }); } }),
          el('button', { text: '⋯', title: 'More', 'aria-label': 'More actions', onclick: (e) => { e.stopPropagation(); const r = e.target.getBoundingClientRect(); showCtx(r.left - 180, r.bottom, trackMenu(t, extraItems)); } })));
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); showCtx(e.clientX, e.clientY, trackMenu(t, extraItems)); });
      return row;
    })));
}
function card(title, sub, image, onClick, opts = {}) {
  const c = el('div', { class: 'card' + (opts.round ? ' round' : ''), onclick: onClick, tabindex: '0', onkeydown: (e) => { if (e.key === 'Enter') onClick(); } },
    el('div', { class: 'art' }, el('img', { src: image || 'logo.png', alt: '', loading: 'lazy' }), opts.onPlay ? el('button', { class: 'hover-play', text: '▶', title: 'Play', 'aria-label': `Play ${title}`, onclick: (e) => { e.stopPropagation(); opts.onPlay(); } }) : null),
    el('b', { text: title }), el('span', { text: sub || '' }));
  if (opts.menu) c.addEventListener('contextmenu', (e) => { e.preventDefault(); showCtx(e.clientX, e.clientY, opts.menu()); });
  return c;
}
const trackCard = (t, list, i) => card(t.title, t.artist, art(t), () => playList(list || [t], i || 0), { onPlay: () => playList(list || [t], i || 0), menu: () => trackMenu(t) });
function collectionCard(c) {
  const open = () => (c.collectionType === 'mix' && c.firstVideoId ? startStation('track', c.firstVideoId, c.title, c.thumbnail) : go('playlist', c.id));
  return card(c.title, c.subtitle || (c.collectionType === 'mix' ? 'Mix' : 'Playlist'), c.thumbnail, open, { onPlay: open });
}
const artistCard = (a) => card(a.name, a.subtitle || 'Artist', a.thumbnail, () => go('artist', a.id), { round: true });
const shelf = (...cards) => el('div', { class: 'shelf' }, cards);
const empty = (title, text, ...actions) => el('div', { class: 'empty' }, el('b', { text: title }), text ? el('p', { text }) : null, actions.length ? el('div', { class: 'row', style: 'justify-content:center' }, actions) : null);
const skeletonShelf = () => el('div', { class: 'shelf' }, Array.from({ length: 6 }, () => el('div', { class: 'card' }, el('div', { class: 'skeleton', style: 'width:160px;height:160px' }), el('div', { class: 'skeleton', style: 'height:12px;margin-top:10px;width:120px' }))));
const errorBox = (e, retry) => el('div', { class: 'empty' }, el('b', { class: 'err', text: e.retryable ? 'BetterYTS is busy right now' : 'Couldn\'t load this' }), el('p', { text: e.message }), retry ? el('button', { text: 'Try again', onclick: retry }) : null);
// A section filled in later, with a loading state, an error state and an empty state.
function lazySection(title, loader, opts = {}) {
  const body = el('div', {}, skeletonShelf());
  const sec = el('section', {}, el('h2', {}, title, opts.more ? el('button', { class: 'more', text: opts.more.label, onclick: opts.more.fn }) : null), body);
  const run = () => { body.replaceChildren(skeletonShelf()); loader().then((content) => { if (!content || (Array.isArray(content) && !content.length)) { if (opts.hideEmpty) sec.remove(); else body.replaceChildren(empty('Nothing here yet', opts.emptyText || '')); } else body.replaceChildren(...[content].flat()); }).catch((e) => body.replaceChildren(errorBox(e, run))); };
  run();
  return sec;
}
const tracksOf = (page) => page.items.filter((i) => i.itemType === 'track');

// ---------- now playing ----------
function renderNow() {
  const t = queue.current;
  applyArtLook();
  $('nowTitle').textContent = t ? t.title : 'Nothing playing';
  $('nowArtist').textContent = t ? t.artist : 'Pick a song, playlist or station';
  $('nowArtist').onclick = (e) => { e.preventDefault(); if (t?.artistId) go('artist', t.artistId); };
  $('nowSource').textContent = t ? (station ? `Station · ${station.seed.title} · ${station.mix}` : 'YouTube · official player') : '';
  $('bar-title').textContent = t ? t.title : 'BetterYTS Music'; $('bar-artist').textContent = t ? t.artist : '';
  $('bar-art').src = t ? art(t) : 'logo.png';
  $('song-art').src = $('bar-art').src;
  const fav = t && isFav(t.id);
  $('like').textContent = fav ? '♥ Liked' : '♡ Like'; $('bar-like').textContent = fav ? '♥' : '♡'; $('bar-like').classList.toggle('on', !!fav);
  $('dislike').textContent = t && isDisliked(t.id) ? 'Disliked' : 'Dislike';
  for (const b of ['like', 'dislike', 'add-to', 'radio', 'share', 'bar-like']) $(b).disabled = !t;
  $('shuffle').classList.toggle('on', !!queue.shuffle);
  $('repeat').classList.toggle('on', queue.repeat !== 'off'); $('repeat').textContent = queue.repeat === 'one' ? '↻¹' : '↻';
  $('repeat').title = `Repeat: ${queue.repeat} (Ctrl+R)`;
  document.title = t ? `${t.title} · ${t.artist} — BetterYTS Music` : 'BetterYTS Music';
  pushMedia();
}
function pushMedia() {
  const t = queue.current; if (!t) return;
  invoke('media_update', { title: t.title, artist: t.artist, art: art(t), playing, position, duration }).catch(() => {});
  pushExtras();
}

// ---------- desktop extras (ideas from Pear Desktop's plugins) ----------
// Discord "Listening to" status and a now-playing text file for OBS. Both are opt-in.
let discordKey = '', discordWarned = false;
function pushExtras() {
  const t = queue.current;
  if (prefs.discord && t) {
    const key = `${t.id}|${playing}|${Math.round(duration)}`;
    if (key !== discordKey) {
      discordKey = key;
      invoke('discord_update', { clientId: prefs.discordId || '', title: t.title, artist: t.artist, art: art(t), trackId: t.id, position, duration, playing })
        .then(() => { discordWarned = false; })
        .catch((e) => { discordKey = ''; if (!discordWarned) { discordWarned = true; toast(`Discord: ${e}`); } });
    }
  }
  if (prefs.nowPlayingFile && t) invoke('now_playing_file', { on: true, text: `${t.artist} - ${t.title}` }).catch(() => {});
}

// Album colours (the accent follows the cover) and ambient mode (the cover glows behind the panel).
let lookKey = '';
function applyArtLook() {
  const t = queue.current, src = t ? art(t) : '';
  const key = `${t?.id}|${!!prefs.ambient}|${!!prefs.albumColor}|${settings.theme}`;
  if (key === lookKey) return;
  lookKey = key;
  document.body.classList.toggle('ambient', !!prefs.ambient && !!t);
  $('right').style.setProperty('--art', prefs.ambient && src ? `url("${src.replace(/["\\\n]/g, '')}")` : 'none');
  const root = document.documentElement.style;
  if (!prefs.albumColor || !t) { root.removeProperty('--accent'); return; }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (queue.current?.id !== t.id) return;
    try {
      const c = document.createElement('canvas'); c.width = c.height = 24;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0, 24, 24);
      const d = g.getImageData(0, 0, 24, 24).data;
      // The most colourful part of the cover, weighted by saturation, made readable on dark and light.
      let r = 0, gr = 0, b = 0, w = 0;
      for (let i = 0; i < d.length; i += 4) { const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]); const s = mx ? (mx - mn) / mx : 0; const k = s * s * (mx / 255) + 0.001; r += d[i] * k; gr += d[i + 1] * k; b += d[i + 2] * k; w += k; }
      const [h, sat] = rgbToHsl(r / w, gr / w, b / w);
      const light = document.documentElement.dataset.theme === 'daylight';
      root.setProperty('--accent', `hsl(${Math.round(h)} ${Math.round(Math.max(sat, 0.55) * 100)}% ${light ? 38 : 62}%)`);
    } catch (e) { root.removeProperty('--accent'); /* cover not readable: keep the theme's colour */ }
  };
  img.src = src;
}
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

// Captions: the embed's own caption tracks, picked from the Info tab or switched on by default.
let ccFor = null, ccTrack = null;
function captionList() { try { return yt?.getOption?.('captions', 'tracklist') || []; } catch (e) { return []; } }
function setCaptions(code) {
  if (!ytReady) return;
  try {
    if (code) { yt.loadModule('captions'); yt.setOption('captions', 'track', { languageCode: code }); } else yt.unloadModule('captions');
    ccTrack = code || null;
  } catch (e) { toast('Captions aren\'t available for this song'); }
}
function autoCaptions(id) {
  if (!ytReady || queue.current?.id !== id || ccFor === id) return;
  ccFor = id;
  try { yt.loadModule('captions'); } catch (e) { return; }
  setTimeout(() => {
    if (queue.current?.id !== id) return;
    const lang = (prefs.captionsLang || navigator.language || 'en').slice(0, 2).toLowerCase();
    const list = captionList(), pick = list.find((c) => (c.languageCode || '').toLowerCase().startsWith(lang));
    if (pick) setCaptions(pick.languageCode); else { try { yt.unloadModule('captions'); } catch (e) { /* none */ } }
  }, 1200);
}
function captionsBox() {
  const box = el('div', { class: 'row' });
  let tries = 0;
  const draw = () => {
    const list = captionList();
    if (!list.length) {
      box.replaceChildren(el('button', { class: 'pill', text: tries ? 'Look again' : 'Captions…', onclick: () => { tries++; try { yt.loadModule('captions'); } catch (e) { /* not ready */ } box.replaceChildren(el('span', { class: 'small muted', text: 'Looking for captions…' })); setTimeout(draw, 1300); } }),
        tries ? el('span', { class: 'small muted', text: 'This song has no captions.' }) : null);
      return;
    }
    const sel = el('select', { 'aria-label': 'Captions' }, el('option', { value: '', text: 'Captions off' }), list.map((c) => el('option', { value: c.languageCode, text: c.displayName || c.languageName || c.languageCode })));
    sel.value = ccTrack || '';
    sel.onchange = () => setCaptions(sel.value);
    box.replaceChildren(el('span', { class: 'small', text: 'Captions' }), sel);
  };
  draw();
  return box;
}

// Right panel: Up next / Lyrics / Info.
let rtab = prefs.rtab || 'queue';
function renderRight() {
  document.querySelectorAll('[data-rtab]').forEach((b) => b.classList.toggle('on', b.dataset.rtab === rtab));
  const body = $('rbody'); body.replaceChildren();
  const t = queue.current;
  if (rtab === 'queue') {
    const upNext = queue.tracks.map((x, i) => [x, i]).filter(([, i]) => i >= queue.position).slice(0, 40);
    if (!upNext.length) { body.append(empty('Your queue is empty', 'Play something, or start a station.')); return; }
    body.append(el('p', { class: 'muted small', text: station ? `Station · ${station.seed.title} keeps going` : `${queue.tracks.length - queue.position - 1} up next` }),
      el('ol', {}, upNext.map(([x, i]) => { const li = el('li', { class: i === queue.position ? 'cur' : '', onclick: () => jump(i) }, el('img', { src: art(x), alt: '' }), el('span', { text: `${x.title} · ${x.artist}` })); li.addEventListener('contextmenu', (e) => { e.preventDefault(); showCtx(e.clientX, e.clientY, trackMenu(x, [{ label: 'Remove from queue', fn: () => removeFromQueue(i) }])); }); return li; })),
      el('div', { class: 'row' }, el('button', { class: 'pill', text: 'Open queue', onclick: () => go('queue') })));
  } else if (rtab === 'lyrics') {
    if (!t) body.append(empty('No song playing', ''));
    else body.append(lyricsBox(t, false));
  } else {
    if (!t) { body.append(empty('No song playing', '')); return; }
    const info = el('div', { class: 'panel' },
      el('p', {}, el('b', { text: t.title })), el('p', { class: 'muted', text: t.artist }),
      el('p', { class: 'small muted', text: [t.duration, t.plays].filter(Boolean).join(' · ') }),
      el('p', { class: 'small', text: 'Source: YouTube, through the official embedded player (stays visible, as YouTube\'s terms require).' }),
      station ? el('p', { class: 'small', text: `Playing from the ${station.seed.title} station (${station.mix} mix).` }) : null);
    const counts = el('p', { class: 'small muted' });
    if (pluginOn('dislikes')) { counts.textContent = 'Loading like counts…'; core('plugin.dislikes', { id: t.id }).then((d) => { counts.textContent = `👍 ${d.likes ?? '?'} · 👎 ${d.dislikes ?? '?'} (Return YouTube Dislike)`; }).catch(() => { counts.textContent = 'Like counts unavailable.'; }); }
    body.append(info, counts, captionsBox(), el('div', { class: 'row' },
      el('button', { class: 'pill', text: 'Open in YouTube Music', onclick: () => openLink(`https://music.youtube.com/watch?v=${encodeURIComponent(t.id)}`) }),
      t.artistId ? el('button', { class: 'pill', text: 'Artist page', onclick: () => go('artist', t.artistId) }) : null));
  }
}
const jump = (i) => core('queue.jump', { position: i }).then((q) => { setQueue(q); playCurrent(); }).catch(fail);
document.querySelectorAll('[data-rtab]').forEach((b) => b.addEventListener('click', () => { rtab = b.dataset.rtab; prefs.rtab = rtab; savePrefs(); renderRight(); if (rtab === 'lyrics' && queue.current) loadLyrics(queue.current); }));

// ---------- lyrics ----------
const lyricsCache = new Map();
async function loadLyrics(t) {
  if (!pluginOn('lyrics') || lyricsCache.has(t.id)) return;
  lyricsCache.set(t.id, { loading: true });
  try { lyricsCache.set(t.id, await core('plugin.lyrics', { track: t })); } catch (e) { lyricsCache.set(t.id, { error: e.message }); }
  if (queue.current?.id === t.id) { if (rtab === 'lyrics') renderRight(); if (route.view === 'lyrics') render(); }
}
function lyricsBox(t, big) {
  const box = el('div', { class: 'lyrics' + (big ? ' big' : '') });
  if (!pluginOn('lyrics')) { box.append(empty('Synced lyrics are off', 'Lyrics come from LRCLIB, a free community lyrics database.', el('button', { class: 'primary', text: 'Turn on lyrics', onclick: async () => { await setPlugin('lyrics', true); loadLyrics(t); renderRight(); if (route.view === 'lyrics') render(); } }))); return box; }
  const l = lyricsCache.get(t.id);
  if (!l || l.loading) { loadLyrics(t); box.append(el('p', { class: 'muted', text: 'Finding lyrics…' })); return box; }
  if (l.error) { box.append(empty('Couldn\'t load lyrics', l.error, el('button', { text: 'Try again', onclick: () => { lyricsCache.delete(t.id); loadLyrics(t); } }))); return box; }
  if (l.instrumental) { box.append(empty('Instrumental', 'No words in this one.')); return box; }
  if (l.synced?.length) { for (const line of l.synced) box.append(el('p', { 'data-t': String(line.time), text: line.text || '♪', onclick: () => seekTo(line.time) })); return box; }
  if (l.plain) { for (const line of l.plain.split('\n')) box.append(el('p', { text: line || ' ' })); return box; }
  box.append(empty('No lyrics found', 'LRCLIB doesn\'t have this song yet.'));
  return box;
}
function highlightLyrics() {
  for (const box of document.querySelectorAll('.lyrics')) {
    const lines = [...box.querySelectorAll('p[data-t]')]; if (!lines.length) continue;
    let cur = null; for (const p of lines) { if (Number(p.dataset.t) <= position + 0.25) cur = p; else break; }
    for (const p of lines) p.classList.toggle('on', p === cur);
    if (cur && cur.dataset.shown !== '1') { lines.forEach((p) => delete p.dataset.shown); cur.dataset.shown = '1'; cur.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); }
  }
}

// ---------- settings helpers ----------
async function setPlugin(id, on) { try { settings = await core('plugins.set', { id, enabled: on }); scheduleSync(); } catch (e) { fail(e); } }
function applyTheme() { document.documentElement.dataset.theme = settings.theme || 'betteryts'; if (typeof applyArtLook === 'function') { lookKey = ''; applyArtLook(); } }
function applyLayout() {
  document.body.classList.toggle('collapsed', !!prefs.collapsed);
  document.body.classList.toggle('noright', !!prefs.hideRight);
  $('collapse').textContent = prefs.collapsed ? '»' : '«';
}
function applyBehaviour() {
  invoke('set_behaviour', { closeToTray: !!prefs.closeToTray, notify: prefs.notify !== false }).catch(() => {});
  if (prefs.hotkeys) invoke('set_global_hotkeys', { on: true }).catch((e) => toast(`Global shortcuts: ${e}`));
}

// ---------- sync ----------
let syncTimer = 0, syncing = false, syncState = { enabled: false };
let historySyncTimer = 0, historySyncing = false, historySyncState = { enabled: false, librarySyncEnabled: false };

async function syncHistoryNow(quiet = true) {
  if (historySyncing) return;
  historySyncing = true;
  try {
    const status = await core('historySync.status');
    historySyncState = status.state || { enabled: false };
    historySyncState.librarySyncEnabled = status.librarySyncEnabled;
    if (!historySyncState.enabled) return;
    const result = await core('historySync.now');
    const updated = await core('historySync.status');
    historySyncState = updated.state || historySyncState;
    historySyncState.librarySyncEnabled = updated.librarySyncEnabled;
    if (result.changed) {
      library = result.library;
      renderSide();
      if (['home', 'library', 'userPlaylist', 'liked'].includes(route.view)) render();
      if (!quiet) toast('Listening history synced');
    } else if (!quiet) toast('Listening history already up to date');
  } catch (error) {
    const updated = await core('historySync.status').catch(() => null);
    if (updated) {
      historySyncState = updated.state || historySyncState;
      historySyncState.librarySyncEnabled = updated.librarySyncEnabled;
    }
    if (!quiet) fail(error);
  } finally {
    historySyncing = false;
  }
}

async function syncNow(quiet = true) {
  if (syncing) return;
  syncing = true; renderSyncBadge('Syncing…');
  try {
    syncState = await core('sync.status');
    if (!syncState.enabled) return;
    const r = await core('sync.now');
    syncState = await core('sync.status');
    if (r.changed) { library = r.library; settings = await core('settings.get').catch(() => settings); applyTheme(); renderSide(); if (['home', 'library', 'userPlaylist', 'liked'].includes(route.view)) render(); if (!quiet) toast('Synced'); }
    else if (!quiet) toast('Already up to date');
  } catch (e) { syncState = await core('sync.status').catch(() => syncState); if (!quiet) fail(e); } finally { syncing = false; renderSyncBadge(); }
}

function scheduleSync() {
  clearTimeout(syncTimer);
  if (syncState.enabled) syncTimer = setTimeout(() => syncNow(true), 5000);
  clearTimeout(historySyncTimer);
  if (historySyncState.enabled) historySyncTimer = setTimeout(() => syncHistoryNow(true), 5000);
}
setInterval(() => {
  syncNow(true);
  syncHistoryNow(true);
}, 300_000);
function renderSyncBadge(text) {
  const b = $('sync-badge'); b.hidden = false;
  b.textContent = text || (syncState.enabled ? (syncState.lastError ? '⚠ Sync problem' : `✓ Synced${syncState.lastSync ? ' ' + ago(syncState.lastSync) : ''}`) : 'Sync off');
  b.title = syncState.lastError || 'Open sync settings';
  b.onclick = () => go('settings', 'sync');
  b.style.cursor = 'pointer';
}

// ---------- Link nearby devices (BTLink): this computer hosts or follows a host ----------
let lan = null, lanTimer = 0;
async function lanPoll() {
  try {
    const o = await core('lan.poll');
    lan = o.active ? o : null;
    for (const e of o.events || []) {
      if (e.type === 'connected') toast(lan?.role === 'host' ? `${e.name} joined` : `Linked with ${e.name}`);
      else if (e.type === 'disconnected') toast(`${e.name || 'A device'} left`);
      else if (e.type === 'denied') toast('The host has locked the controls');
      else if (e.type === 'control' && lan?.role === 'member') applyLan(e.command, e.inMs);
      else if (e.type === 'control' && lan?.role === 'host') hostRequest(e.command);
    }
    if (route.view === 'link') renderLinkStatus();
  } catch (e) { /* the next poll retries */ }
  lanTimer = lan ? setTimeout(lanPoll, 40) : 0;
}
function lanSend(command, leadMs = 150) { return core('lan.send', { command, leadMs }).catch(() => {}); }
function applyLan(cmd, inMs) {
  const late = Math.max(0, -inMs) / 1000, pos = lanPosition(cmd.position);
  const run = {
    custom: () => { try { const m = JSON.parse(cmd.data); $('nowTitle').textContent = m.title; $('nowArtist').textContent = m.artist; $('bar-title').textContent = m.title; $('bar-artist').textContent = m.artist; } catch (e) { /* bad metadata */ } },
    load: () => { if (isVideoId(cmd.id)) load(cmd.id, false, pos); },
    play: () => { if (ytReady) { yt.seekTo(pos + late, true); yt.playVideo(); } else if (pendingLoad) { pendingLoad[1] = true; pendingLoad[2] = pos + late; } },
    pause: () => { if (ytReady) { yt.pauseVideo(); yt.seekTo(pos, true); } else if (pendingLoad) { pendingLoad[1] = false; pendingLoad[2] = pos; } },
    seek: () => { if (ytReady) yt.seekTo(pos + (playing ? late : 0), true); },
    stop: () => { if (ytReady) yt.pauseVideo(); else if (pendingLoad) pendingLoad[1] = false; },
  }[cmd.type];
  if (!run) return;
  if (cmd.type === 'custom' || cmd.type === 'load' || inMs <= 0) run(); else setTimeout(run, inMs);
}
// Room commands come from other devices: only YouTube video IDs and real positions are accepted.
const isVideoId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
const lanPosition = (p, max = Infinity) => (Number.isFinite(p) ? Math.min(Math.max(0, p), max) : 0);
function hostRequest(cmd) {
  if (cmd.type === 'play' && !playing) togglePlay();
  else if (cmd.type === 'pause' && playing) togglePlay();
  else if (cmd.type === 'seek' && ytReady && duration) { const to = lanPosition(cmd.position, duration); lanSend({ type: 'seek', position: to }, 60); yt.seekTo(to, true); }
}
function renderLinkStatus() {
  const box = $('linkStatus');
  if (!box) return;
  box.replaceChildren();
  if (!lan) { box.append(el('p', { class: 'muted', text: 'Not linked.' })); return; }
  const inviteUrl = lan.invite ? `betterytsmusic://link?i=${encodeURIComponent(lan.invite)}` : null;
  box.append(el('p', {}, el('b', { text: lan.role === 'host' ? `Hosting · ${lan.peers.length} linked` : (lan.peers[0] ? `Linked with ${lan.peers[0].name}` : 'Connecting…') })));
  if (inviteUrl) box.append(el('code', { class: 'code', text: inviteUrl }), el('div', { class: 'row', style: 'margin-top:8px' }, el('button', { text: 'Copy invite', onclick: () => copy(inviteUrl, 'Invite copied') })));
  for (const p of lan.peers) box.append(el('p', { class: 'muted', text: `${p.name} · key ${p.fingerprint}` }));
  if (lan.rttMs != null) box.append(el('p', { class: 'muted', text: `Round trip ${lan.rttMs.toFixed(1)} ms` }));
  if (lan.role === 'host') { const lock = el('input', { type: 'checkbox' }); lock.checked = lan.locked; lock.onchange = () => core('lan.lock', { locked: lock.checked }).catch(fail); box.append(el('label', { class: 'row' }, lock, el('span', { text: 'Only I control playback' }))); }
  box.append(el('button', { text: lan.role === 'host' ? 'Stop hosting' : 'Leave', onclick: async () => { await core('lan.leave').catch(() => {}); lan = null; renderLinkStatus(); } }));
}

// ---------- sidebar ----------
const NAV = [
  ['home', '⌂', 'Home'], ['explore', '◎', 'Explore'], ['search', '⌕', 'Search'], ['library', '♫', 'Library'],
  ['stations', '◉', 'Stations'], ['queue', '≡', 'Queue'], ['lyrics', '❝', 'Lyrics'], ['insights', '▦', 'Insights'],
  ['link', '⇄', 'Listen together'], ['social', '☺', 'Social'], ['integrations', '⚡', 'Integrations'], ['settings', '⚙', 'Settings'],
];
const LIB_SUB = [['liked', 'Liked songs'], ['playlists', 'Playlists'], ['artists', 'Artists'], ['history', 'Recently played'], ['smart', 'Smart playlists']];
function renderNav() {
  const nav = $('nav'); nav.replaceChildren();
  for (const [id, ico, label] of NAV) {
    nav.append(el('button', { 'data-view': id, title: label, onclick: () => go(id) }, el('span', { class: 'ico', text: ico }), el('span', { class: 'lbl', text: label }), id === 'social' ? el('span', { class: 'lbl planned', text: 'Planned' }) : null));
    if (id === 'library' && (route.view === 'library' || route.view === 'userPlaylist')) for (const [sub, l] of LIB_SUB) nav.append(el('button', { class: 'sub', 'data-sub': sub, onclick: () => go('library', sub) }, el('span', { class: 'lbl', text: l })));
  }
  nav.querySelectorAll('button[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === route.view || (route.view === 'userPlaylist' && b.dataset.view === 'library')));
  nav.querySelectorAll('button[data-sub]').forEach((b) => b.classList.toggle('on', route.view === 'library' && b.dataset.sub === (route.arg || 'liked')));
}
function renderSide() {
  const ul = $('side-playlists'); ul.replaceChildren();
  ul.append(el('li', { onclick: () => go('library', 'liked'), title: 'Liked songs' }, el('img', { src: library.favorites[0] ? art(library.favorites[0]) : 'logo.png', alt: '' }), el('span', { text: `♥ Liked songs · ${library.favorites.length}` })));
  for (const p of library.playlists.slice(0, 12)) {
    const li = el('li', { onclick: () => go('userPlaylist', p.id), title: p.name }, el('img', { src: p.tracks[0] ? art(p.tracks[0]) : 'logo.png', alt: '' }), el('span', { text: p.name }));
    li.addEventListener('contextmenu', (e) => { e.preventDefault(); showCtx(e.clientX, e.clientY, playlistMenu(p)); });
    ul.append(li);
  }
  renderSideRecent();
}
function renderSideRecent() {
  const ul = $('side-recent'); ul.replaceChildren();
  const seen = new Set();
  for (const t of library.history) { if (seen.has(t.id)) continue; seen.add(t.id); if (seen.size > 6) break; const li = el('li', { onclick: () => playList([t]), title: `${t.title} · ${t.artist}` }, el('img', { src: art(t), alt: '' }), el('span', { text: t.title })); li.addEventListener('contextmenu', (e) => { e.preventDefault(); showCtx(e.clientX, e.clientY, trackMenu(t)); }); ul.append(li); }
  if (!seen.size) ul.append(el('li', { class: 'muted small', text: 'Songs you play show up here.' }));
}
function playlistMenu(p) {
  return [
    { label: '▶ Play', fn: () => playList(p.tracks) }, { label: 'Shuffle', fn: () => playList(p.tracks, 0, true) },
    { label: 'Start radio', fn: () => startStation('library', p.id, p.name, p.tracks[0] && art(p.tracks[0]), null, p.tracks) },
    '-', { label: 'Rename…', fn: async () => { const n = await ask('Rename playlist', 'Name', p.name); if (n) libOp('library.renamePlaylist', { id: p.id, name: n }, 'Renamed'); } },
    { label: 'Duplicate', fn: () => libOp('library.duplicatePlaylist', { id: p.id }, 'Duplicated') },
    { label: 'Remove duplicate songs', fn: () => libOp('library.dedupePlaylist', { id: p.id }, (n) => `Removed ${n || 0} duplicates`) },
    { label: 'Delete…', fn: async () => { if (await confirmBox('Delete playlist?', `“${p.name}” will be removed from this computer${syncState.enabled ? ' and your synced devices' : ''}.`, 'Delete')) { await libOp('library.deletePlaylist', { id: p.id }, 'Playlist deleted'); if (route.view === 'userPlaylist' && route.arg === p.id) go('library', 'playlists'); } } },
  ];
}

// ---------- router ----------
let route = { view: 'home', arg: null };
const hist = []; let hpos = -1;
function go(view, arg = null, push = true) {
  if (!views[view]) view = 'home';
  route = { view, arg };
  if (push) { hist.splice(hpos + 1); hist.push(route); hpos = hist.length - 1; }
  leaveFull(); render();
}
// The full player covers the page, so going anywhere closes it (and a hidden panel hides again).
function leaveFull() { document.body.classList.remove('full'); applyLayout(); }
function back() { if (hpos > 0) { hpos--; route = hist[hpos]; leaveFull(); render(); } }
function forward() { if (hpos < hist.length - 1) { hpos++; route = hist[hpos]; leaveFull(); render(); } }
let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  renderNav();
  $('back').disabled = hpos <= 0; $('forward').disabled = hpos >= hist.length - 1;
  const root = $('main');
  const m = el('div'); root.replaceChildren(m); root.scrollTop = 0;
  try { await views[route.view](m, route.arg, () => seq === renderSeq); } catch (e) { if (seq === renderSeq) m.replaceChildren(errorBox(e, render)); }
}

// ---------- home ----------
const HOME_SECTIONS = [
  ['hero', 'Featured and shortcuts'], ['moods', 'Moods'], ['stats', 'Your week in numbers'], ['continue', 'Recently played'],
  ['picks', 'Quick picks'], ['made', 'Made for you'], ['taste', 'Picked for your taste'], ['newrel', 'New releases'],
  ['trending', 'Trending playlists'], ['stations', 'Your stations'], ['smart', 'Smart playlists'], ['artists', 'Artists you follow'], ['feed', 'New from artists you follow'],
];
const MOODS = ['Chill', 'Focus', 'Workout', 'Party', 'Feel good', 'Sleep', 'Romance', 'Throwback', 'Sad', 'Gaming'];
const GENRES = ['Pop', 'Hip-hop', 'Rock', 'Electronic', 'R&B', 'Indie', 'Jazz', 'Classical', 'Country', 'Latin', 'K-pop', 'Metal', 'Lo-fi', 'Anime', 'Afrobeats', 'Reggae'];
function homeOrder() {
  const order = (prefs.homeOrder || []).filter((id) => HOME_SECTIONS.some(([s]) => s === id));
  for (const [id] of HOME_SECTIONS) if (!order.includes(id)) order.push(id);
  return order;
}
const homeHidden = (id) => (prefs.homeHidden || []).includes(id);
async function customizeHome() {
  let order = homeOrder(); const hidden = new Set(prefs.homeHidden || []);
  await modal((close) => {
    const list = el('div');
    const draw = () => list.replaceChildren(...order.map((id, i) => {
      const box = el('input', { type: 'checkbox' }); box.checked = !hidden.has(id);
      box.onchange = () => { box.checked ? hidden.delete(id) : hidden.add(id); };
      return el('div', { class: 'setting' }, el('label', { class: 'row' }, box, el('span', { text: HOME_SECTIONS.find(([s]) => s === id)[1] })),
        el('div', { class: 'row' }, el('button', { class: 'icon', text: '↑', disabled: i === 0, 'aria-label': 'Move up', onclick: () => { [order[i - 1], order[i]] = [order[i], order[i - 1]]; draw(); } }), el('button', { class: 'icon', text: '↓', disabled: i === order.length - 1, 'aria-label': 'Move down', onclick: () => { [order[i + 1], order[i]] = [order[i], order[i + 1]]; draw(); } })));
    }));
    draw();
    return [el('h2', { text: 'Customize Home' }), el('p', { class: 'muted', text: 'Choose which sections show and in what order.' }), list,
      el('div', { class: 'row', style: 'margin-top:14px;justify-content:flex-end' }, el('button', { text: 'Reset', onclick: () => { order = HOME_SECTIONS.map(([s]) => s); hidden.clear(); draw(); } }), el('button', { class: 'primary', text: 'Save', onclick: () => { prefs.homeOrder = order; prefs.homeHidden = [...hidden]; savePrefs(); close(true); } }))];
  });
  if (route.view === 'home') render();
}
function greeting() { const h = new Date().getHours(); return h < 5 ? 'Late night listening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; }
const searchTracks = (q, n = 12) => cached(`s:${q}`, () => core('search', { query: q, filter: 'songs' })).then((p) => tracksOf(p).filter((t) => !t.live).slice(0, n));
const searchCollections = (q, n = 12) => cached(`c:${q}`, () => core('search', { query: q, filter: 'playlists' })).then((p) => p.items.filter((i) => i.itemType === 'collection').slice(0, n));
function uniqueHistory(n) { const seen = new Set(), out = []; for (const t of library.history) { if (!seen.has(t.id)) { seen.add(t.id); out.push(t); } if (out.length >= n) break; } return out; }

const homeBuilders = {
  hero(m) {
    const recent = uniqueHistory(1)[0];
    const lead = queue.current || recent;
    const feature = lead
      ? el('div', { class: 'feature', onclick: () => (queue.current ? togglePlay() : playList(uniqueHistory(30))) },
        el('img', { class: 'bg', src: art(lead), alt: '' }), el('span', { class: 'eyebrow', text: queue.current ? 'Continue listening' : 'Jump back in' }),
        el('h3', { text: lead.title }), el('span', { text: queue.current ? `${lead.artist} · ${queue.tracks.length} in your queue` : `${lead.artist} · plays your recent songs` }),
        el('button', { class: 'play-big', text: '▶', 'aria-label': 'Play', onclick: (e) => { e.stopPropagation(); queue.current ? togglePlay() : playList(uniqueHistory(30)); } }))
      : el('div', { class: 'feature', onclick: () => go('explore') }, el('span', { class: 'eyebrow', text: 'Welcome to BetterYTS Music' }), el('h3', { text: 'Find your sound' }), el('span', { text: 'Search anything, or explore moods and genres. No account needed.' }), el('button', { class: 'play-big', text: '→', 'aria-label': 'Explore', onclick: (e) => { e.stopPropagation(); go('explore'); } }));
    const tile = (title, sub, image, fn) => el('div', { class: 'tile', onclick: fn, tabindex: '0' }, image ? el('img', { src: image, alt: '' }) : null, el('b', { text: title }), el('span', { text: sub }));
    m.append(el('div', { class: 'hero' }, feature, el('div', { class: 'tiles' },
      tile('Liked songs', `${library.favorites.length} songs`, library.favorites[0] && art(library.favorites[0]), () => go('library', 'liked')),
      tile('Recently played', `${uniqueHistory(500).length} songs`, library.history[0] && art(library.history[0]), () => go('library', 'history')),
      tile('Stations', 'Endless radio from anything', null, () => go('stations')),
      tile('Insights', 'Your listening, on this computer', null, () => go('insights')))));
  },
  moods(m) {
    const out = el('div');
    const chips = el('div', { class: 'chips' }, MOODS.map((mood) => el('button', { class: 'chip', text: mood, onclick: (e) => {
      chips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === e.target));
      out.replaceChildren(lazySection(`${mood} playlists`, async () => (await searchCollections(`${mood} music playlist`)).map(collectionCard)));
    } })));
    m.append(el('h2', { text: 'Moods' }), chips, out);
  },
  async stats(m) {
    const i = await core('insights', { today: today() }).catch(() => null);
    if (!i || !i.totalPlays) return;
    m.append(el('h2', {}, 'Your listening', el('button', { class: 'more', text: 'Insights →', onclick: () => go('insights') })),
      el('div', { class: 'stats' }, [[i.minutes, 'minutes'], [i.totalPlays, 'plays'], [i.distinctTracks, 'songs'], [i.distinctArtists, 'artists'], [i.currentStreak, 'day streak']].map(([v, l]) => el('div', { class: 'stat' }, el('b', { text: String(v) }), el('span', { class: 'muted', text: l })))));
  },
  continue(m) {
    const recent = uniqueHistory(16);
    if (!recent.length) return;
    m.append(el('h2', {}, 'Recently played', el('button', { class: 'more', text: 'See all', onclick: () => go('library', 'history') })), shelf(recent.map((t, i) => trackCard(t, recent, i))));
  },
  picks(m) {
    // A daily mix of what you like: liked songs and recent plays, reshuffled once a day.
    const pool = [...library.favorites, ...uniqueHistory(60)].filter((t, i, a) => a.findIndex((x) => x.id === t.id) === i);
    if (pool.length < 4) return;
    let seed = today(); const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const picks = pool.map((t) => [rnd(), t]).sort((a, b) => a[0] - b[0]).map(([, t]) => t).slice(0, 8);
    m.append(el('h2', {}, 'Daily mix', el('button', { class: 'more', text: 'Play all', onclick: () => playList(picks) })), el('div', { class: 'panel' }, trackTable(picks)));
  },
  async made(m) {
    const i = await core('insights', { today: today() }).catch(() => null);
    const seeds = (i?.topTracks || []).map((x) => x.track).slice(0, 6);
    if (!seeds.length) return;
    m.append(el('h2', { text: 'Made for you' }), el('p', { class: 'muted small', text: 'Radio stations built from the songs you play most.' }),
      shelf(seeds.map((t) => card(`${t.title} Radio`, `With ${t.artist} and more`, art(t), () => startStation('track', t.id, t.title, art(t), t), { onPlay: () => startStation('track', t.id, t.title, art(t), t) }))));
  },
  taste(m) {
    const tastes = (prefs.tastes || []).slice(0, 3);
    if (!tastes.length) { m.append(el('h2', { text: 'Picked for your taste' }), empty('Tell us what you like', 'Pick a few genres and Home fills in with them.', el('button', { class: 'primary', text: 'Choose genres', onclick: () => onboarding(2) }))); return; }
    for (const g of tastes) m.append(lazySection(`${g} for you`, async () => { const ts = await searchTracks(`${g} hits`); return shelf(ts.map((t, i) => trackCard(t, ts, i))); }, { hideEmpty: true }));
  },
  newrel(m) { m.append(lazySection('New releases', async () => { const ts = await searchTracks('new music this week official audio'); return shelf(ts.map((t, i) => trackCard(t, ts, i))); }, { more: { label: 'Explore →', fn: () => go('explore') } })); },
  trending(m) { m.append(lazySection('Trending playlists', async () => shelf((await searchCollections('top hits playlist')).map(collectionCard)))); },
  async stations(m) {
    const st = await core('stations.list').catch(() => ({ saved: [], recent: [] }));
    const all = [...st.saved, ...st.recent.filter((r) => !st.saved.some((s) => s.id === r.id))];
    if (!all.length) return;
    m.append(el('h2', {}, 'Your stations', el('button', { class: 'more', text: 'All stations', onclick: () => go('stations') })), shelf(all.map((s) => card(s.seed.title, s.saved ? 'Saved station' : 'Recent station', s.seed.art, () => resumeStation(s.id), { onPlay: () => resumeStation(s.id) }))));
  },
  async smart(m) {
    const smart = await core('smart.list').catch(() => []);
    const nonEmpty = smart.filter((s) => s.count);
    if (!nonEmpty.length) return;
    m.append(el('h2', {}, 'Smart playlists', el('button', { class: 'more', text: 'Manage', onclick: () => go('library', 'smart') })), shelf(nonEmpty.map((s) => card(s.name, `${s.count} songs · ${s.description}`, s.art[0], () => go('library', `smart:${s.id}`), { onPlay: async () => playList((await core('smart.tracks', { id: s.id })).tracks) }))));
  },
  artists(m) {
    if (!library.followed?.length) return;
    m.append(el('h2', {}, 'Artists you follow', el('button', { class: 'more', text: 'See all', onclick: () => go('library', 'artists') })), shelf(library.followed.map(artistCard)));
  },
  feed(m) {
    if (!library.followed?.length) return;
    m.append(lazySection('New from artists you follow', async () => { const f = await cached('feed', () => core('feed')); const ts = f.tracks.slice(0, 20); return ts.length ? shelf(ts.map((t, i) => trackCard(t, ts, i))) : null; }, { hideEmpty: true }));
  },
};

// ---------- views ----------
const views = {
  async home(m, _arg, live) {
    m.append(el('div', { class: 'row' }, el('div', { style: 'flex:1' }, el('h1', { text: greeting() }), el('p', { class: 'muted', style: 'margin:0', text: library.history.length ? 'Here\'s what\'s on for you today.' : 'Start anywhere. Your home fills in as you listen.' })), el('button', { text: 'Customize', title: 'Choose and reorder Home sections', onclick: customizeHome })));
    for (const id of homeOrder()) {
      if (homeHidden(id) || !live()) continue;
      const sec = el('section', { 'data-home': id });
      m.append(sec);
      try { await homeBuilders[id](sec); } catch (e) { sec.remove(); }
    }
  },

  explore(m, arg) {
    m.append(el('h1', { text: 'Explore' }), el('p', { class: 'muted', text: 'Browse by mood and genre. Results come live from YouTube search through the BetterYTS API.' }));
    const pick = arg || prefs.lastExplore || 'Chill';
    const chips = (list) => el('div', { class: 'chips', style: 'margin:8px 0' }, list.map((g) => el('button', { class: 'chip' + (g === pick ? ' on' : ''), text: g, onclick: () => { prefs.lastExplore = g; savePrefs(); go('explore', g, false); } })));
    m.append(el('h2', { text: 'Moods' }), chips(MOODS), el('h2', { text: 'Genres' }), chips(GENRES));
    m.append(lazySection(`${pick} playlists`, async () => shelf((await searchCollections(`${pick} playlist`)).map(collectionCard))));
    m.append(lazySection(`Popular ${pick.toLowerCase()} songs`, async () => { const ts = await searchTracks(`${pick} songs`, 20); return el('div', { class: 'panel' }, trackTable(ts)); }));
    m.append(el('div', { class: 'row', style: 'margin-top:12px' }, el('button', { class: 'primary', text: `Start a ${pick} station`, onclick: async () => { try { const ts = await searchTracks(`${pick} songs`, 1); if (ts[0]) startStation('track', ts[0].id, `${pick} mix`, art(ts[0]), ts[0]); } catch (e) { fail(e); } } })));
  },

  async search(m, arg) {
    const q = (arg?.q ?? arg ?? '').trim();
    const filter = arg?.filter || 'all';
    if (!q) {
      m.append(el('h1', { text: 'Search' }), el('p', { class: 'muted', text: 'Type in the bar above. Paste a YouTube or YouTube Music link to open it directly.' }));
      if (library.searches?.length) m.append(el('h2', {}, 'Recent searches', el('button', { class: 'more', text: 'Clear', onclick: () => libOp('library.clearSearches', {}, 'Cleared').then(render) })), el('div', { class: 'chips' }, library.searches.slice(0, 16).map((s) => el('button', { class: 'chip', text: s.query, onclick: () => go('search', { q: s.query }) }))));
      m.append(el('h2', { text: 'Browse' }), el('div', { class: 'chips' }, [...MOODS, ...GENRES].map((g) => el('button', { class: 'chip', text: g, onclick: () => go('explore', g) }))));
      return;
    }
    $('q').value = q;
    m.append(el('h1', { text: `“${q}”` }), el('div', { class: 'chips', style: 'margin:10px 0 4px' }, [['all', 'All'], ['songs', 'Songs'], ['artists', 'Artists'], ['playlists', 'Playlists']].map(([f, l]) => el('button', { class: 'chip' + (f === filter ? ' on' : ''), text: l, onclick: () => go('search', { q, filter: f }, false) }))));
    const body = el('div', {}, skeletonShelf()); m.append(body);
    let next = null; const items = [];
    const draw = () => {
      body.replaceChildren();
      const tracks = items.filter((i) => i.itemType === 'track'), artists = items.filter((i) => i.itemType === 'artist'), cols = items.filter((i) => i.itemType === 'collection');
      if (!items.length) { body.append(empty('No results', 'Try different words, or check the spelling.')); return; }
      if (filter === 'all' && artists[0]) {
        const a = artists[0];
        body.append(el('div', { class: 'two' }, el('div', {}, el('h2', { text: 'Top result' }), el('div', { class: 'panel row', style: 'cursor:pointer;gap:16px', onclick: () => go('artist', a.id) }, el('img', { src: a.thumbnail || 'logo.png', alt: '', style: 'width:96px;height:96px;border-radius:50%;object-fit:cover' }), el('div', {}, el('b', { style: 'font-size:22px;display:block', text: a.name }), el('span', { class: 'muted', text: a.subtitle || 'Artist' })), el('button', { class: 'primary', style: 'margin-left:auto', text: 'Radio', onclick: (e) => { e.stopPropagation(); startStation('artist', a.id, a.name, a.thumbnail); } }))),
          el('div', {}, el('h2', { text: 'Songs' }), el('div', { class: 'panel' }, trackTable(tracks.slice(0, 4), { numbered: false, compact: true })))));
      }
      if (tracks.length && filter !== 'artists' && filter !== 'playlists') body.append(el('h2', {}, 'Songs', el('button', { class: 'more', text: 'Play all', onclick: () => playList(tracks) })), el('div', { class: 'panel' }, trackTable(tracks)));
      if (artists.length) body.append(el('h2', { text: 'Artists' }), filter === 'artists' ? el('div', { class: 'grid-cards' }, artists.map(artistCard)) : shelf(artists.map(artistCard)));
      if (cols.length) body.append(el('h2', { text: 'Playlists and mixes' }), filter === 'playlists' ? el('div', { class: 'grid-cards' }, cols.map(collectionCard)) : shelf(cols.map(collectionCard)));
      if (next) body.append(el('div', { class: 'row', style: 'justify-content:center;margin-top:16px' }, el('button', { text: 'Load more', onclick: more })));
    };
    const more = async () => {
      try { const p = await core('search', { query: q, filter, page: next || undefined }); items.push(...p.items); next = p.next; draw(); }
      catch (e) { body.replaceChildren(errorBox(e, more)); }
    };
    await more();
    core('library.addSearch', { query: q }).then((r) => { library = r.library; }).catch(() => {});
  },

  async artist(m, id) {
    m.append(el('div', { class: 'skeleton', style: 'height:200px' }));
    const page = await core('artist', { id });
    m.replaceChildren();
    const a = page.artist;
    if (page.banner) m.append(el('div', { class: 'banner' }, el('img', { src: page.banner, alt: '' })));
    const follow = el('button', { text: isFollowed(a.id) ? 'Following' : 'Follow', onclick: async () => { await libOp('library.follow', { artist: a }, (on) => on ? `Following ${a.name}` : `Unfollowed ${a.name}`); follow.textContent = isFollowed(a.id) ? 'Following' : 'Follow'; cache.delete('feed'); } });
    const tracks = [...page.tracks];
    m.append(el('div', { class: 'head' }, el('img', { class: 'cover round', src: a.thumbnail || 'logo.png', alt: '' }), el('div', {}, el('p', { class: 'muted', style: 'margin:0', text: 'Artist' }), el('h1', { text: a.name }), a.subtitle ? el('p', { class: 'muted', text: a.subtitle }) : null,
      el('div', { class: 'row' }, el('button', { class: 'primary', text: '▶ Play', onclick: () => playList(tracks) }), el('button', { text: 'Shuffle', onclick: () => playList(tracks, 0, true) }), el('button', { text: 'Radio', onclick: () => startStation('artist', a.id, a.name, a.thumbnail) }), follow,
        el('button', { text: 'Hide artist', title: 'Never show this artist', onclick: async () => { if (await confirmBox('Hide artist?', `${a.name} won't show in search, stations or the feed. Undo in Settings › Discovery.`, 'Hide')) { try { settings = await core('settings.hideArtist', { name: a.name, id: a.id }); toast('Hidden'); back(); } catch (e) { fail(e); } } } })))));
    if (page.description) m.append(el('p', { class: 'muted', style: 'max-width:760px', text: page.description.length > 420 ? page.description.slice(0, 420) + '…' : page.description }));
    const list = el('div', { class: 'panel' }, trackTable(tracks));
    m.append(el('h2', { text: 'Songs' }), list);
    let next = page.next;
    const moreBtn = el('button', { text: 'Load more', onclick: async () => { try { const p = await core('artist', { id, page: next, name: page.artist.name }); tracks.push(...p.tracks); next = p.next; list.replaceChildren(trackTable(tracks)); moreBtn.hidden = !next; } catch (e) { fail(e); } } });
    moreBtn.hidden = !next;
    m.append(el('div', { class: 'row', style: 'justify-content:center;margin-top:12px' }, moreBtn));
  },

  async playlist(m, id) {
    m.append(el('div', { class: 'skeleton', style: 'height:180px' }));
    const p = await core('playlist', { id });
    m.replaceChildren();
    const tracks = [...p.tracks];
    m.append(el('div', { class: 'head' }, el('img', { class: 'cover', src: p.thumbnail || (tracks[0] && art(tracks[0])) || 'logo.png', alt: '' }), el('div', {}, el('p', { class: 'muted', style: 'margin:0', text: 'Playlist' }), el('h1', { text: p.title }), el('p', { class: 'muted', text: [p.subtitle, `${tracks.length}${p.next ? '+' : ''} songs`].filter(Boolean).join(' · ') }),
      el('div', { class: 'row' }, el('button', { class: 'primary', text: '▶ Play', onclick: () => playList(tracks) }), el('button', { text: 'Shuffle', onclick: () => playList(tracks, 0, true) }), el('button', { text: 'Radio', onclick: () => startStation('playlist', p.id, p.title, p.thumbnail) }),
        el('button', { text: 'Save to library', title: 'Copy these songs into a playlist of your own', onclick: () => libOp('library.createPlaylist', { name: p.title, tracks }, `Saved “${p.title}”`) }),
        el('button', { text: 'Like all', onclick: () => libOp('library.likeMany', { tracks }, (n) => `Liked ${n ?? tracks.length} songs`) })))));
    const list = el('div', { class: 'panel' }, trackTable(tracks));
    m.append(list);
    let next = p.next;
    const moreBtn = el('button', { text: 'Load more', onclick: async () => { try { const x = await core('playlist', { id, page: next }); tracks.push(...x.tracks); next = x.next; list.replaceChildren(trackTable(tracks)); moreBtn.hidden = !next; } catch (e) { fail(e); } } });
    moreBtn.hidden = !next;
    m.append(el('div', { class: 'row', style: 'justify-content:center;margin-top:12px' }, moreBtn));
  },

  userPlaylist(m, id) {
    const p = library.playlists.find((x) => x.id === id);
    if (!p) { m.append(empty('Playlist not found', 'It may have been deleted on another device.', el('button', { text: 'Back to library', onclick: () => go('library', 'playlists') }))); return; }
    m.append(el('div', { class: 'head' }, el('img', { class: 'cover', src: p.tracks[0] ? art(p.tracks[0]) : 'logo.png', alt: '' }), el('div', {}, el('p', { class: 'muted', style: 'margin:0', text: 'Your playlist' }), el('h1', { text: p.name }), el('p', { class: 'muted', text: `${p.tracks.length} songs · ${fmt(p.tracks.reduce((s, t) => s + (t.durationSeconds || 0), 0))}` }),
      el('div', { class: 'row' }, el('button', { class: 'primary', text: '▶ Play', disabled: !p.tracks.length, onclick: () => playList(p.tracks) }), el('button', { text: 'Shuffle', disabled: !p.tracks.length, onclick: () => playList(p.tracks, 0, true) }),
        el('button', { text: 'Radio', disabled: !p.tracks.length, onclick: () => startStation('library', p.id, p.name, p.tracks[0] && art(p.tracks[0]), null, p.tracks) }),
        el('button', { text: 'VRChat ProTV', title: 'Copy a ProTV playlist for VRChat worlds', disabled: !p.tracks.length, onclick: async () => { try { copy(await core('plugin.protv', { name: p.name, tracks: p.tracks }), 'ProTV playlist copied'); } catch (e) { fail(e); } } }),
        el('button', { text: '⋯ More', onclick: (e) => { const r = e.target.getBoundingClientRect(); showCtx(r.left, r.bottom, playlistMenu(p)); } })))));
    m.append(el('div', { class: 'panel' }, trackTable(p.tracks, {
      emptyTitle: 'This playlist is empty', emptyText: 'Right-click any song › Add to playlist.',
      extra: (t, i) => [
        { label: 'Move up', disabled: i === 0, fn: () => libOp('library.movePlaylistTrack', { id, from: i, to: i - 1 }).then(render) },
        { label: 'Move down', disabled: i === p.tracks.length - 1, fn: () => libOp('library.movePlaylistTrack', { id, from: i, to: i + 1 }).then(render) },
        { label: 'Remove from this playlist', fn: () => libOp('library.removeFromPlaylist', { id, index: i }, 'Removed').then(render) },
      ],
    })));
  },

  async library(m, sub = 'liked') {
    sub = sub || 'liked';
    const tabs = [['liked', 'Liked songs'], ['playlists', 'Playlists'], ['artists', 'Artists'], ['history', 'Recently played'], ['smart', 'Smart playlists'], ['disliked', 'Disliked'], ['albums', 'Albums'], ['files', 'Downloads & files']];
    m.append(el('h1', { text: 'Your library' }), el('div', { class: 'chips', style: 'margin:10px 0 18px' }, tabs.map(([id, l]) => el('button', { class: 'chip' + (sub === id || sub.startsWith(id + ':') ? ' on' : ''), text: l, onclick: () => go('library', id, false) }))));
    if (sub === 'liked') {
      const f = library.favorites;
      m.append(el('div', { class: 'row' }, el('button', { class: 'primary', text: '▶ Play', disabled: !f.length, onclick: () => playList(f) }), el('button', { text: 'Shuffle', disabled: !f.length, onclick: () => playList(f, 0, true) }), el('button', { text: 'Add all to playlist…', disabled: !f.length, onclick: () => addToPlaylist(f) }), el('span', { class: 'muted', text: `${f.length} songs` })),
        el('div', { class: 'panel', style: 'margin-top:12px' }, trackTable(f, { emptyTitle: 'No liked songs yet', emptyText: 'Press ♡ on any song and it lands here.' })));
    } else if (sub === 'playlists') {
      m.append(el('div', { class: 'row' }, el('button', { class: 'primary', text: '+ New playlist', onclick: newPlaylist })));
      m.append(library.playlists.length ? el('div', { class: 'grid-cards', style: 'margin-top:14px' }, library.playlists.map((p) => card(p.name, `${p.tracks.length} songs${p.source ? ' · imported' : ''}`, p.tracks[0] && art(p.tracks[0]), () => go('userPlaylist', p.id), { onPlay: () => playList(p.tracks), menu: () => playlistMenu(p) })))
        : empty('No playlists yet', 'Make one here, save a YouTube playlist from its page, or bring yours over with Settings › Library › Import backup.'));
    } else if (sub === 'artists') {
      m.append(library.followed?.length ? el('div', { class: 'grid-cards' }, library.followed.map(artistCard)) : empty('You don\'t follow anyone yet', 'Open an artist and press Follow. Their new songs show on Home.'));
    } else if (sub === 'history') {
      const h = library.history;
      m.append(el('div', { class: 'row' }, el('button', { text: 'Clear history', disabled: !h.length, onclick: async () => { if (await confirmBox('Clear history?', 'Removes your recently played list. Insights keep their totals (clear those in Settings › Privacy).', 'Clear')) libOp('library.clearHistory', {}, 'History cleared').then(render); } })),
        el('div', { class: 'panel', style: 'margin-top:12px' }, trackTable(h, { emptyTitle: 'Nothing played yet', extra: (t) => [{ label: 'Remove from history', fn: () => libOp('library.removeHistory', { id: t.id }, 'Removed').then(render) }] })));
    } else if (sub === 'smart' || sub.startsWith('smart:')) {
      await smartView(m, sub.startsWith('smart:') ? sub.slice(6) : null);
    } else if (sub === 'disliked') {
      m.append(el('p', { class: 'muted', text: 'Stations and autoplay never play these, and they\'re skipped if they come up.' }), el('div', { class: 'panel' }, trackTable(library.disliked || [], { emptyTitle: 'No dislikes', extra: (t) => [{ label: 'Remove dislike', fn: () => toggleDislike(t).then(render) }] })));
    } else if (sub === 'albums') {
      m.append(empty('Albums are planned', 'The BetterYTS API doesn\'t return album pages yet. Saved YouTube playlists (including album playlists) live under Playlists.'), el('div', { class: 'row', style: 'justify-content:center' }, planned()));
    } else if (sub === 'files') {
      m.append(empty('Downloads aren\'t available', 'Songs play through YouTube\'s official player, which can\'t be saved for offline use. The Android app plays music files stored on your phone (with equalizer and BPM/key analysis). Playing local files on desktop is planned.'), el('div', { class: 'row', style: 'justify-content:center' }, planned('Desktop local files: planned')));
    }
  },

  stations: async (m) => {
    m.append(el('h1', { text: 'Stations' }), el('p', { class: 'muted', text: 'Endless radio that learns: skips in the first 30 seconds and dislikes steer it away; songs you finish steer it closer.' }));
    const st = await core('stations.list');
    if (st.current) {
      const c = st.current;
      m.append(el('div', { class: 'panel' }, el('h2', { style: 'margin-top:0', text: `Now: ${c.seed.title}` }), el('div', { class: 'chips' },
        ...['familiar', 'balanced', 'discover', 'smart'].map((mix) => el('button', { class: 'chip' + (c.mix === mix ? ' on' : ''), text: mix[0].toUpperCase() + mix.slice(1), title: { familiar: 'Mostly songs and artists you know', balanced: 'A mix of known and new', discover: 'Mostly new to you', smart: 'Uses BPM, key and genre analysis where available' }[mix], onclick: async () => { try { await core('station.tune', { mix }); toast(`Tuned to ${mix}`); render(); } catch (e) { fail(e); } } })),
        el('button', { text: c.saved ? 'Saved ✓' : 'Save station', disabled: c.saved, onclick: async () => { try { await core('station.save'); toast('Station saved'); render(); } catch (e) { fail(e); } } }),
        el('button', { text: 'Stop station', onclick: async () => { await core('station.stop').catch(() => {}); station = null; renderNow(); render(); } }))));
    }
    const row = (s) => card(s.seed.title, `${s.saved ? 'Saved' : 'Recent'} · ${s.mix}`, s.seed.art, () => resumeStation(s.id), { onPlay: () => resumeStation(s.id), menu: () => [{ label: '▶ Resume', fn: () => resumeStation(s.id) }, { label: 'Delete', fn: async () => { try { await core('station.delete', { id: s.id }); render(); } catch (e) { fail(e); } } }] });
    if (st.saved.length) m.append(el('h2', { text: 'Saved' }), el('div', { class: 'grid-cards' }, st.saved.map(row)));
    if (st.recent.length) m.append(el('h2', { text: 'Recent' }), el('div', { class: 'grid-cards' }, st.recent.map(row)));
    if (!st.saved.length && !st.recent.length && !st.current) m.append(empty('No stations yet', 'Right-click any song › Start radio, or press Radio on an artist or playlist.', el('button', { class: 'primary', text: 'Explore', onclick: () => go('explore') })));
  },

  queue(m) {
    m.append(el('div', { class: 'row' }, el('h1', { style: 'flex:1', text: 'Queue' }),
      el('button', { text: queue.shuffle ? 'Shuffle on' : 'Shuffle', onclick: () => queueOp('queue.shuffle') }),
      el('button', { text: `Repeat: ${queue.repeat}`, onclick: () => queueOp('queue.repeat') }),
      el('button', { text: 'Save as playlist', disabled: !queue.tracks.length, onclick: async () => { const n = await ask('Save queue as playlist', 'Playlist name', station ? `${station.seed.title} mix` : 'My queue'); if (n) libOp('library.createPlaylist', { name: n, tracks: queue.tracks }, `Saved “${n}”`); } }),
      el('button', { text: 'Clear', disabled: !queue.tracks.length, onclick: async () => { if (await confirmBox('Clear the queue?', 'Stops the music and empties the queue.', 'Clear')) { if (ytReady) yt.stopVideo(); await core('station.stop').catch(() => {}); station = null; queueOp('queue.clear'); } } })));
    if (station) m.append(el('p', { class: 'muted', text: `Station: ${station.seed.title} keeps adding songs as the queue runs low.` }));
    m.append(el('div', { class: 'panel' }, trackTable(queue.tracks, {
      emptyTitle: 'Your queue is empty', emptyText: 'Play anything, or right-click a song › Add to queue.',
      playAll: (i) => jump(i),
      extra: (t, i) => [
        { label: 'Move up', disabled: i === 0, fn: () => queueOp('queue.move', { from: i, to: i - 1 }) },
        { label: 'Move down', disabled: i === queue.tracks.length - 1, fn: () => queueOp('queue.move', { from: i, to: i + 1 }) },
        { label: 'Remove from queue', fn: () => removeFromQueue(i) },
      ],
    })));
  },

  lyrics(m) {
    const t = queue.current;
    m.append(el('h1', { text: 'Lyrics' }));
    if (!t) { m.append(empty('Nothing playing', 'Lyrics follow the song that\'s playing.')); return; }
    m.append(el('p', { class: 'muted', text: `${t.title} · ${t.artist} · click a line to jump there` }), lyricsBox(t, true));
  },

  async insights(m) {
    m.append(el('h1', { text: 'Insights' }), el('p', { class: 'muted', text: 'Worked out on this computer from what you play. Never uploaded.' }));
    const i = await core('insights', { today: today() });
    if (!i.totalPlays) { m.append(empty('No stats yet', 'Play some songs and your listening shows up here.')); return; }
    m.append(el('div', { class: 'stats' }, [[i.minutes, 'minutes listened'], [i.totalPlays, 'plays'], [i.distinctTracks, 'different songs'], [i.distinctArtists, 'artists'], [i.currentStreak, 'day streak'], [i.longestStreak, 'longest streak'], [i.daysActive, 'days active']].map(([v, l]) => el('div', { class: 'stat' }, el('b', { text: String(v ?? 0) }), el('span', { class: 'muted', text: l })))));
    const max = Math.max(1, ...i.hours);
    m.append(el('h2', { text: i.listener || 'When you listen' }), el('div', { class: 'panel' }, el('div', { class: 'bars' }, i.hours.map((n, h) => { const s = el('span', { class: n === max ? 'peak' : '', title: `${h}:00 · ${n} plays` }); s.style.height = `${4 + 96 * n / max}%`; return s; })), el('div', { class: 'row muted small', style: 'justify-content:space-between' }, el('span', { text: '0:00' }), el('span', { text: '12:00' }), el('span', { text: '23:00' }))));
    m.append(el('div', { class: 'two' },
      el('div', {}, el('h2', { text: 'Top artists' }), el('div', { class: 'panel' }, i.topArtists.length ? i.topArtists.map((a, n) => el('div', { class: 'setting' }, el('span', { text: `${n + 1}. ${a.name}` }), el('span', { class: 'muted', text: `${a.plays} plays` }))) : el('p', { class: 'muted', text: 'Not enough plays yet.' }))),
      el('div', {}, el('h2', { text: 'Top songs' }), el('div', { class: 'panel' }, trackTable(i.topTracks.map((x) => x.track), { numbered: true })))));
    if (i.since) m.append(el('p', { class: 'muted small', text: `Counting since ${new Date(i.since).toLocaleDateString()}.` }));
  },

  link(m) {
    m.append(el('h1', { text: 'Listen together' }), el('p', { class: 'muted', text: 'Play in sync with phones and computers on the same network. Encrypted (Noise protocol), and only devices with your invite can join. Each device plays YouTube\'s own player; the link keeps them together.' }));
    const invite = el('input', { type: 'text', placeholder: 'Paste an invite (btlink:1:… or betterytsmusic://link?i=…)', style: 'width:100%' });
    m.append(el('div', { class: 'two' },
      el('div', { class: 'panel' }, el('h2', { style: 'margin-top:0', text: 'Host' }), el('p', { class: 'muted', text: 'Others follow what this computer plays.' }), el('button', { class: 'primary', text: 'Host on this network', onclick: async () => { try { await core('lan.host', { name: prefs.name || 'BetterYTS desktop' }); if (!lanTimer) lanPoll(); } catch (e) { fail(e); } } })),
      el('div', { class: 'panel' }, el('h2', { style: 'margin-top:0', text: 'Join' }), invite, el('div', { class: 'row', style: 'margin-top:8px' }, el('button', { text: 'Join', onclick: async () => { try { await core('lan.join', { invite: invite.value, name: prefs.name || 'BetterYTS desktop' }); if (ytReady) yt.pauseVideo(); if (!lanTimer) lanPoll(); } catch (e) { fail(e); } } })))),
    el('h2', { text: 'Status' }), el('div', { id: 'linkStatus', class: 'panel' }));
    m.append(el('h2', { text: 'Over the internet' }), el('p', { class: 'muted', text: 'Listening rooms with friends anywhere work on the website (yts.foulfoxhacks.dev). Joining internet rooms from the desktop app is planned.' }), el('div', { class: 'row' }, el('button', { text: 'Open rooms on the website', onclick: () => openLink('https://yts.foulfoxhacks.dev/music') }), planned()));
    renderLinkStatus();
  },

  social(m) {
    m.append(el('h1', {}, 'Social', planned()), el('p', { class: 'muted', text: 'Profiles, friends\' activity and shared listening history aren\'t built yet. BetterYTS has no accounts by design, so this will be opt-in and work through your encrypted sync code.' }));
    m.append(el('h2', { text: 'What works today' }), el('div', { class: 'two' },
      el('div', { class: 'panel' }, el('b', { text: 'Listen together' }), el('p', { class: 'muted', text: 'Play in sync with devices on your network.' }), el('button', { text: 'Open', onclick: () => go('link') })),
      el('div', { class: 'panel' }, el('b', { text: 'Share songs' }), el('p', { class: 'muted', text: 'Right-click any song › Copy link: tracking parameters are removed.' }))));
  },

  async integrations(m) {
    m.append(el('h1', { text: 'Integrations' }), el('p', { class: 'muted', text: 'What BetterYTS connects to, what each one can see, and its status. Nothing is connected unless you turn it on.' }));
    const sync = await core('sync.status').catch(() => ({ enabled: false }));
    const diag = await core('diagnostics.get').catch(() => null);
    const item = (name, status, text, perms, ...actions) => el('div', { class: 'panel', style: 'margin-bottom:12px' },
      el('div', { class: 'row' }, el('b', { style: 'flex:1;font-size:16px', text: name }), el('span', { class: 'badge', text: status })),
      el('p', { class: 'muted', text }), perms ? el('p', { class: 'small', text: `Can see: ${perms}` }) : null, actions.length ? el('div', { class: 'row' }, actions) : null);
    m.append(
      item('BetterYTS API', diag?.summary?.failures ? 'Connected · recent errors' : 'Connected', 'Search, artist and playlist pages come from yts.foulfoxhacks.dev.', 'your search words and the pages you open (no account, no ID)', el('button', { text: 'Diagnostics', onclick: () => go('settings', 'developer') })),
      item('YouTube player', 'Built in', 'Songs play through YouTube\'s official embedded player, which stays visible as YouTube\'s terms require.', 'the songs you play (YouTube\'s own cookies are blocked with the no-cookie player)'),
      item('Encrypted sync', sync.enabled ? 'On' : 'Off', 'Keeps likes, playlists, smart playlists and settings the same on Android, the website and other computers. End-to-end encrypted.', 'an encrypted blob it can\'t read', el('button', { text: sync.enabled ? 'Manage' : 'Set up', onclick: () => go('settings', 'sync') })),
      item('ListenBrainz', settings.scrobbling ? 'Connected' : 'Not connected', 'Open-source scrobbling: sends what you finish listening to your ListenBrainz profile.', 'song title, artist and time for songs you play past half-way or 4 minutes',
        settings.scrobbling ? el('button', { text: 'Disconnect', onclick: async () => { try { settings = await core('scrobble.disconnect'); toast('Disconnected'); render(); } catch (e) { fail(e); } } })
          : el('button', { class: 'primary', text: 'Connect…', onclick: async () => { const token = await ask('Connect ListenBrainz', 'Paste your user token from listenbrainz.org/settings'); if (!token) return; try { const r = await core('scrobble.connect', { token }); settings = r.settings; toast(`Connected as ${r.user}`); render(); } catch (e) { fail(e); } } }),
        el('button', { text: 'Get a token', onclick: () => openLink('https://listenbrainz.org/settings/') })),
      item('Listen together (LAN)', lan ? 'Active' : 'Ready', 'Encrypted sync with nearby devices.', 'only devices you invite', el('button', { text: 'Open', onclick: () => go('link') })),
      item('VRChat ProTV', 'Ready', 'Copy any of your playlists as a ProTV playlist for VRChat worlds (open a playlist › VRChat ProTV). Sending straight into a world uses the Android app.', null),
      item('Spotify import', 'Android app', 'Import Spotify playlists by matching each song on YouTube. Available in the Android app; your imports reach this computer through sync.', null),
      item('YouTube account import', 'Android app', 'Read-only import of your YouTube playlists and likes. Available in the Android app; syncs here.', null),
      discordItem(),
      item('Now playing for streamers (OBS)', prefs.nowPlayingFile ? 'On' : 'Off', 'Writes “Artist - Title” to a text file that OBS (Text source › Read from file) or other stream tools can show.', 'nothing leaves this computer',
        el('button', { text: prefs.nowPlayingFile ? 'Turn off' : 'Turn on', onclick: async () => { prefs.nowPlayingFile = !prefs.nowPlayingFile; savePrefs(); try { const path = await invoke('now_playing_file', { on: prefs.nowPlayingFile, text: queue.current ? `${queue.current.artist} - ${queue.current.title}` : '' }); if (prefs.nowPlayingFile) copy(path, 'On. File path copied'); else toast('Off'); } catch (e) { fail(e); } render(); } })),
      item('Last.fm', 'Planned', 'Scrobbling to Last.fm. ListenBrainz works today.', null),
    );
  },

  async profile(m) {
    const i = await core('insights', { today: today() }).catch(() => null);
    m.append(el('div', { class: 'head' }, el('div', { class: 'avatar', style: 'width:120px;height:120px;font-size:48px;display:flex;align-items:center;justify-content:center', text: (prefs.name || 'You')[0].toUpperCase() }),
      el('div', {}, el('p', { class: 'muted', style: 'margin:0', text: 'Local profile · no account' }), el('h1', { text: prefs.name || 'You' }), el('div', { class: 'row' }, el('button', { text: 'Edit name', onclick: async () => { const n = await ask('Your name', 'Shown on this computer and to linked devices', prefs.name || ''); if (n) { prefs.name = n; savePrefs(); $('avatar').textContent = n[0].toUpperCase(); render(); } } }), el('button', { text: 'Insights', onclick: () => go('insights') }), el('button', { text: 'Sync', onclick: () => go('settings', 'sync') })))));
    m.append(el('div', { class: 'stats' }, [[library.favorites.length, 'liked songs'], [library.playlists.length, 'playlists'], [library.followed?.length || 0, 'artists followed'], [i?.minutes || 0, 'minutes listened']].map(([v, l]) => el('div', { class: 'stat' }, el('b', { text: String(v) }), el('span', { class: 'muted', text: l })))));
    m.append(el('p', { class: 'muted', style: 'margin-top:16px', text: 'Everything here lives on this computer. Turn on sync to share it with your phone and the website.' }));
  },

  async settings(m, cat = 'appearance') {
    cat = cat || 'appearance';
    const cats = [['appearance', 'Appearance'], ['playback', 'Playback'], ['audio', 'Audio'], ['discovery', 'Discovery'], ['library', 'Library & backup'], ['sync', 'Accounts & sync'], ['integrations', 'Integrations'], ['notifications', 'Notifications'], ['desktop', 'Desktop'], ['privacy', 'Privacy'], ['developer', 'Developer'], ['about', 'About']];
    const body = el('div');
    m.append(el('h1', { text: 'Settings' }), el('div', { class: 'settings', style: 'margin-top:14px' }, el('nav', {}, cats.map(([id, l]) => el('button', { class: id === cat ? 'on' : '', text: l, onclick: () => go('settings', id, false) }))), body));
    await settingsPages[cat](body);
  },
};

// Smart playlists: built-in ones plus your own rules, worked out on this computer.
async function smartView(m, openId) {
  const list = await core('smart.list');
  if (openId) {
    const s = list.find((x) => x.id === openId);
    const r = await core('smart.tracks', { id: openId });
    m.append(el('h2', { text: s ? s.name : 'Smart playlist' }), el('p', { class: 'muted', text: r.description }),
      el('div', { class: 'row' }, el('button', { class: 'primary', text: '▶ Play', disabled: !r.tracks.length, onclick: () => playList(r.tracks) }), el('button', { text: 'Shuffle', disabled: !r.tracks.length, onclick: () => playList(r.tracks, 0, true) }), el('button', { text: 'Save as normal playlist', disabled: !r.tracks.length, onclick: () => libOp('library.createPlaylist', { name: s?.name || 'Smart playlist', tracks: r.tracks }, 'Saved') }),
        s && !s.builtIn ? el('button', { text: 'Delete', onclick: async () => { if (await confirmBox('Delete smart playlist?', s.name, 'Delete')) { try { const x = await core('smart.delete', { id: s.id }); library = x.library; scheduleSync(); go('library', 'smart', false); } catch (e) { fail(e); } } } }) : null),
      el('div', { class: 'panel', style: 'margin-top:12px' }, trackTable(r.tracks, { emptyTitle: 'No songs match yet', emptyText: 'Smart playlists fill in as you like and play songs.' })));
    return;
  }
  m.append(el('div', { class: 'row' }, el('button', { class: 'primary', text: '+ New smart playlist', onclick: editSmart }), el('span', { class: 'muted', text: 'Rules like “liked songs under 3 minutes” or “not played for 30 days”.' })));
  m.append(el('div', { class: 'grid-cards', style: 'margin-top:14px' }, list.map((s) => card(s.name, `${s.count} songs · ${s.description}`, s.art[0], () => go('library', `smart:${s.id}`), { onPlay: async () => playList((await core('smart.tracks', { id: s.id })).tracks) }))));
}
async function editSmart() {
  const rule = { source: 'all', sort: 'natural', limit: 100, excludeLive: true, excludeDevice: false };
  const name = el('input', { type: 'text', placeholder: 'Name', style: 'width:100%' });
  const sel = (key, opts) => { const s = el('select', {}, opts.map(([v, l]) => el('option', { value: v, text: l }))); s.value = rule[key]; s.onchange = () => { rule[key] = s.value; preview(); }; return s; };
  const num = (key, ph) => { const i = el('input', { type: 'text', placeholder: ph, style: 'width:120px', inputmode: 'numeric' }); i.oninput = () => { const v = parseInt(i.value, 10); rule[key] = Number.isFinite(v) && v >= 0 ? v : undefined; preview(); }; return i; };
  const txt = (key, ph) => { const i = el('input', { type: 'text', placeholder: ph }); i.oninput = () => { rule[key] = i.value.trim() || undefined; preview(); }; return i; };
  const out = el('p', { class: 'muted' });
  let timer = 0;
  const preview = () => { clearTimeout(timer); timer = setTimeout(async () => { try { const p = await core('smart.preview', { rule }); out.textContent = `${p.count} songs · ${p.description}`; } catch (e) { out.textContent = e.message; } }, 250); };
  preview();
  const saved = await modal((close) => [el('h2', { text: 'New smart playlist' }), name,
    el('div', { class: 'setting' }, el('span', { text: 'From' }), sel('source', [['all', 'Everything'], ['favorites', 'Liked songs'], ['history', 'History'], ['playlists', 'Your playlists'], ['played', 'Songs with play stats']])),
    el('div', { class: 'setting' }, el('span', { text: 'Artist contains' }), txt('artist', 'any')),
    el('div', { class: 'setting' }, el('span', { text: 'Title contains' }), txt('title', 'any')),
    el('div', { class: 'setting' }, el('span', { text: 'Length (seconds)' }), el('div', { class: 'row' }, num('minSeconds', 'min'), num('maxSeconds', 'max'))),
    el('div', { class: 'setting' }, el('span', { text: 'Plays' }), el('div', { class: 'row' }, num('minPlays', 'min'), num('maxPlays', 'max'))),
    el('div', { class: 'setting' }, el('span', { text: 'Played in the last … days' }), num('playedWithinDays', 'any')),
    el('div', { class: 'setting' }, el('span', { text: 'Not played for … days' }), num('notPlayedForDays', 'any')),
    el('div', { class: 'setting' }, el('span', { text: 'Sort' }), sel('sort', [['natural', 'Natural'], ['recentlyPlayed', 'Recently played'], ['mostPlayed', 'Most played'], ['leastPlayed', 'Least played'], ['title', 'Title'], ['artist', 'Artist'], ['shortest', 'Shortest'], ['longest', 'Longest']])),
    out,
    el('div', { class: 'row', style: 'justify-content:flex-end' }, el('button', { text: 'Cancel', onclick: () => close(false) }), el('button', { class: 'primary', text: 'Save', onclick: () => { if (!name.value.trim()) { toast('Give it a name'); return; } close(true); } }))]);
  if (!saved) return;
  await libOp('smart.save', { name: name.value.trim(), rule }, 'Smart playlist saved');
  go('library', 'smart', false);
}

// ---------- settings pages ----------
const toggleRow = (title, desc, value, onChange) => { const b = el('input', { type: 'checkbox', 'aria-label': title }); b.checked = !!value; b.onchange = () => onChange(b.checked, b); return el('label', { class: 'setting' }, el('div', {}, el('b', { text: title }), desc ? el('p', { text: desc }) : null), b); };
const actionRow = (title, desc, ...controls) => el('div', { class: 'setting' }, el('div', {}, el('b', { text: title }), desc ? el('p', { text: desc }) : null), el('div', { class: 'row' }, controls));
function discordItem() {
  const id = el('input', { type: 'text', placeholder: 'Discord Application ID (numbers)', value: prefs.discordId || '', inputmode: 'numeric', style: 'width:260px' });
  id.onchange = () => { prefs.discordId = id.value.replace(/\D/g, '').slice(0, 24); id.value = prefs.discordId; savePrefs(); discordKey = ''; pushExtras(); };
  return el('div', { class: 'panel', style: 'margin-bottom:12px' },
    el('div', { class: 'row' }, el('b', { style: 'flex:1;font-size:16px', text: 'Discord Rich Presence' }), el('span', { class: 'badge', text: prefs.discord ? 'On' : 'Off' })),
    el('p', { class: 'muted', text: 'Shows “Listening to <song>” with the artist, cover and a progress bar on your Discord profile, while Discord is running on this computer.' }),
    el('p', { class: 'small', text: 'Can see: the song, artist and cover you\'re playing (shared with Discord only while this is on).' }),
    el('div', { class: 'row' },
      el('button', { class: prefs.discord ? '' : 'primary', text: prefs.discord ? 'Turn off' : 'Turn on', onclick: async () => {
        prefs.discord = !prefs.discord; savePrefs(); discordKey = ''; discordWarned = false;
        if (prefs.discord) pushExtras(); else invoke('discord_clear').catch(() => {});
        render();
      } }),
      discordDefaultId ? null : id,
      discordDefaultId ? null : el('button', { text: 'Get an ID', title: 'Create an application named “BetterYTS Music” and copy its Application ID', onclick: () => openLink('https://discord.com/developers/applications') })),
    discordDefaultId ? null : el('p', { class: 'small muted', text: 'This build has no built-in Discord ID: create a free application named “BetterYTS Music” on Discord\'s developer site and paste its Application ID.' }));
}
let discordDefaultId = '';
invoke('discord_default_id').then((v) => { discordDefaultId = v || ''; }).catch(() => {});

async function exportBackup() {
  try {
    const { text } = await core('backup.export', { appVersion: APP_VERSION });
    const saved = await invoke('save_backup', { name: `betteryts-backup-${new Date().toISOString().slice(0, 10)}.json`, text });
    if (saved) toast('Backup saved');
  } catch (e) { fail(e); }
}
async function importBackup() {
  try {
    const text = await invoke('open_backup'); if (!text) return;
    const mode = await modal((close) => [el('h2', { text: 'Import backup' }), el('p', { class: 'muted', text: 'Merge adds what\'s in the file to your library. Replace makes your library exactly the file.' }), el('div', { class: 'row', style: 'justify-content:flex-end' }, el('button', { text: 'Cancel', onclick: () => close(null) }), el('button', { text: 'Replace', onclick: () => close('replace') }), el('button', { class: 'primary', text: 'Merge', onclick: () => close('merge') }))]);
    if (!mode) return;
    const pv = await core('backup.preview', { text, mode }); const s = pv.summary || {};
    if (!await confirmBox('Import this backup?', `${s.favoritesAdded ?? 0} liked songs, ${s.playlistsAdded ?? 0} playlists, ${s.artistsAdded ?? 0} artists (${s.duplicates ?? 0} already here, ${s.invalid ?? 0} invalid left out).`, 'Import')) return;
    await core('backup.import', { text, mode });
    library = await core('library.get'); settings = await core('settings.get'); applyTheme(); renderSide(); scheduleSync(); toast('Backup imported'); render();
  } catch (e) { fail(e); }
}
const settingsPages = {
  appearance(b) {
    b.append(el('h2', { style: 'margin-top:0', text: 'Theme' }), el('div', { class: 'chips' }, settings.themes.map((t) => el('button', { class: 'chip' + (settings.theme === t.id ? ' on' : ''), text: t.name, onclick: async () => { try { settings = await core('settings.theme', { theme: t.id }); applyTheme(); scheduleSync(); render(); } catch (e) { fail(e); } } }))));
    b.append(el('h2', { text: 'Layout' }),
      toggleRow('Collapsed sidebar', 'Icons only, more room for music.', prefs.collapsed, (v) => { prefs.collapsed = v; savePrefs(); applyLayout(); }),
      toggleRow('Show the now-playing panel', 'The player, queue and lyrics on the right. When hidden, the video moves to the full player view.', !prefs.hideRight, (v) => { prefs.hideRight = !v; savePrefs(); applyLayout(); }),
      actionRow('Home sections', 'Choose and reorder what Home shows.', el('button', { text: 'Customize Home', onclick: customizeHome })),
      actionRow('Sidebar order', 'Reordering the sidebar.', planned()));
    const start = el('select', { 'aria-label': 'Start page' }, [['home', 'Home'], ['explore', 'Explore'], ['library', 'Library'], ['stations', 'Stations'], ['search', 'Search'], ['queue', 'Queue']].map(([v, l]) => el('option', { value: v, text: l })));
    start.value = prefs.startPage || 'home';
    start.onchange = () => { prefs.startPage = start.value; savePrefs(); toast('Opens there next time'); };
    b.append(actionRow('Start page', 'What the app opens to.', start));
    b.append(el('h2', { text: 'Cover art' }),
      toggleRow('Album colours', 'The accent colour follows the cover of the song that\'s playing.', prefs.albumColor, (v) => { prefs.albumColor = v; savePrefs(); lookKey = ''; applyArtLook(); }),
      toggleRow('Ambient mode', 'The cover glows softly behind the now-playing panel.', prefs.ambient, (v) => { prefs.ambient = v; savePrefs(); lookKey = ''; applyArtLook(); }));
  },
  playback(b) {
    b.append(el('h2', { style: 'margin-top:0', text: 'Playback' }),
      toggleRow('Autoplay', 'When the queue runs low, a station keeps the music going with similar songs.', prefs.autoplay !== false, (v) => { prefs.autoplay = v; savePrefs(); if (v) topUp(); }),
      toggleRow('Endless radio', 'Adds “Start radio” to songs and powers autoplay (YouTube Music\'s own radio).', pluginOn('radio'), (v) => setPlugin('radio', v)),
      toggleRow('Dislike skips the song', 'Off: disliking only keeps it out of stations; the song keeps playing.', prefs.dislikeSkips !== false, (v) => { prefs.dislikeSkips = v; savePrefs(); }),
      toggleRow('Captions on by default', 'Shows captions in your language whenever a song has them (most songs don\'t).', prefs.captionsDefault, (v) => { prefs.captionsDefault = v; savePrefs(); if (v && queue.current) { ccFor = null; autoCaptions(queue.current.id); } }),
      toggleRow('Resume where I left off', 'Reopens the last song at the same point when the app starts.', prefs.resumeOnStart !== false, (v) => { prefs.resumeOnStart = v; savePrefs(); }));
    const speed = el('select', {}, ['0.5', '0.75', '1', '1.25', '1.5', '2'].map((v) => el('option', { value: v, text: `${v}×` }))); speed.value = $('speed').value; speed.onchange = () => { $('speed').value = speed.value; $('speed').dispatchEvent(new Event('change')); };
    const sleep = el('select', {}, [['0', 'Off'], ['15', '15 minutes'], ['30', '30 minutes'], ['45', '45 minutes'], ['60', '1 hour'], ['120', '2 hours'], ['end', 'End of this song']].map(([v, l]) => el('option', { value: v, text: l })));
    sleep.value = sleepEndOfSong ? 'end' : '0';
    sleep.onchange = () => { sleepAt = 0; sleepEndOfSong = false; if (sleep.value === 'end') { sleepEndOfSong = true; toast('Stops after this song'); } else if (sleep.value !== '0') { sleepAt = Date.now() + Number(sleep.value) * 60000; toast(`Pausing in ${sleep.value} minutes`); } else toast('Sleep timer off'); };
    b.append(actionRow('Speed', 'Also in the player bar.', speed), actionRow('Sleep timer', sleepAt ? `Pauses at ${new Date(sleepAt).toLocaleTimeString()}` : 'Pause the music later.', sleep),
      actionRow('Crossfade', 'Fading between songs. YouTube\'s player plays one song at a time, so true crossfade isn\'t possible on desktop.', planned('Not possible with the YouTube player')));
  },
  audio(b) {
    b.append(el('h2', { style: 'margin-top:0', text: 'Audio' }),
      toggleRow('Exponential volume', 'Finer control at low volume (the slider is cubed). Off: linear.', !prefs.linearVolume, (v) => { prefs.linearVolume = !v; savePrefs(); applyVolume(); }),
      actionRow('Output device', 'BetterYTS plays through your system\'s default output. Change it in your system\'s sound settings.', planned('Per-app device: planned')),
      actionRow('Equalizer, compressor, skip silence', 'YouTube\'s player can\'t be processed by apps. The Android app has these for songs stored on the phone.', planned('Android, device files')),
      actionRow('Audio quality', 'Chosen automatically by YouTube\'s player from your connection.', el('span', { class: 'muted', text: 'Automatic' })));
  },
  discovery(b) {
    b.append(el('h2', { style: 'margin-top:0', text: 'Plugins' }));
    for (const p of settings.plugins.filter((x) => !['background'].includes(x.id))) b.append(toggleRow(p.name + (p.community ? ' (community)' : ''), p.description, p.enabled, (v) => setPlugin(p.id, v)));
    b.append(actionRow('Background play', 'On desktop the app keeps playing when minimized or closed to the tray (Settings › Desktop).', el('span', { class: 'muted', text: 'Built in' })));
    b.append(el('h2', { text: 'SponsorBlock: what to skip' }), el('div', { class: 'chips' }, settings.sponsorCatalog.map((c) => el('button', { class: 'chip' + (settings.sponsorCategories.includes(c.id) ? ' on' : ''), text: c.name, onclick: async () => { const set = new Set(settings.sponsorCategories); set.has(c.id) ? set.delete(c.id) : set.add(c.id); try { settings = await core('settings.sponsorCategories', { categories: [...set] }); scheduleSync(); render(); } catch (e) { fail(e); } } }))));
    const ch = el('textarea', { rows: '3', style: 'width:100%', placeholder: 'One channel or artist per line' }); ch.value = (settings.hiddenChannels || []).join('\n');
    const words = el('textarea', { rows: '3', style: 'width:100%', placeholder: 'One word or phrase per line' }); words.value = (settings.hiddenWords || []).join('\n');
    b.append(el('h2', { text: 'Hidden' }), el('p', { class: 'muted', text: 'Never show these in search, stations, autoplay or the feed.' }), el('b', { text: 'Channels and artists' }), ch, el('b', { text: 'Words in titles' }), words,
      el('div', { class: 'row', style: 'margin-top:8px' }, el('button', { class: 'primary', text: 'Save hidden lists', onclick: async () => { const split = (s) => s.value.split('\n').map((x) => x.trim()).filter(Boolean); try { settings = await core('settings.hidden', { channels: split(ch), words: split(words) }); cache.clear(); scheduleSync(); toast('Saved'); } catch (e) { fail(e); } } })));
  },
  library(b) {
    b.append(el('h2', { style: 'margin-top:0', text: 'Backup' }), el('p', { class: 'muted', text: 'The same file works in the Android app and on the website: liked songs, playlists, artists, smart playlists, settings and your queue.' }),
      el('div', { class: 'row' }, el('button', { class: 'primary', text: 'Export backup…', onclick: exportBackup }), el('button', { text: 'Import backup…', onclick: importBackup })),
      el('h2', { text: 'Clean up' }),
      actionRow('Search history', `${library.searches?.length || 0} searches`, el('button', { text: 'Clear', onclick: () => libOp('library.clearSearches', {}, 'Search history cleared') })),
      actionRow('Recently played', `${library.history.length} entries`, el('button', { text: 'Clear', onclick: async () => { if (await confirmBox('Clear history?', 'Removes your recently played list.', 'Clear')) libOp('library.clearHistory', {}, 'History cleared'); } })),
      actionRow('Merge playlists', 'Combine two of your playlists into one.', el('button', { text: 'Merge…', disabled: library.playlists.length < 2, onclick: mergePlaylists })));
  },
  async sync(b) {
    b.append(el('h2', { style: 'margin-top:0', text: 'Encrypted sync' }), el('p', { class: 'muted', text: 'Keep this library the same on the website, your phone and other computers. End-to-end encrypted: the server only stores what it can\'t read. No account; your sync code is the key.' }));
    const st = await core('sync.status').catch(() => ({ enabled: false }));
    const hs = await core('historySync.status').catch(() => ({ enabled: false, librarySyncEnabled: false, state: { enabled: false } }));
    syncState = st; renderSyncBadge();
    historySyncState = hs.state || { enabled: false };
    historySyncState.librarySyncEnabled = hs.librarySyncEnabled;
    const codeBox = el('code', { class: 'code' }); codeBox.hidden = true;
    const showCode = (c) => { codeBox.textContent = c; codeBox.hidden = false; };
    if (!st.enabled) {
      const input = el('input', { type: 'text', placeholder: 'BTS1-… code from another device', style: 'width:100%' });
      b.append(el('div', { class: 'panel' }, el('b', { text: 'Start syncing' }), el('p', { class: 'muted', text: 'Creates a new sync code. Enter it on your other devices.' }), el('button', { class: 'primary', text: 'Turn on sync', onclick: async () => { try { const r = await core('sync.create'); library = r.result.library; showCode(r.code); renderSide(); toast('Sync is on'); } catch (e) { fail(e); } } })),
        el('div', { class: 'panel', style: 'margin-top:12px' }, el('b', { text: 'Already syncing elsewhere?' }), el('p', { class: 'muted', text: 'Android: Settings › Sync › Show code. Website: Music › Sync.' }), input, el('div', { class: 'row', style: 'margin-top:8px' }, el('button', { text: 'Join', onclick: async () => { try { const r = await core('sync.join', { code: input.value }); library = r.result.library; settings = await core('settings.get'); applyTheme(); renderSide(); toast('Joined: your library is synced'); render(); } catch (e) { fail(e); } } }))), codeBox);
    } else {
      b.append(el('div', { class: 'panel' }, el('p', {}, el('b', { text: 'Sync is on' })), el('p', { class: 'muted', text: `Last synced ${st.lastSync ? new Date(st.lastSync).toLocaleString() : 'not yet'}` }), st.lastError ? el('p', { class: 'err', text: st.lastError }) : null,
        el('div', { class: 'row' }, el('button', { class: 'primary', text: 'Sync now', onclick: async () => { await syncNow(false); render(); } }), el('button', { text: 'Show code', onclick: async () => showCode(await core('sync.code')) }), el('button', { text: 'Copy code', onclick: async () => copy(await core('sync.code'), 'Sync code copied') }),
          el('button', { text: 'Turn off…', onclick: async () => { const choice = await modal((close) => [el('h2', { text: 'Turn off sync?' }), el('p', { class: 'muted', text: 'Your library stays on this computer either way.' }), el('div', { class: 'row', style: 'justify-content:flex-end' }, el('button', { text: 'Cancel', onclick: () => close(null) }), el('button', { text: 'Turn off, keep server copy', onclick: () => close('keep') }), el('button', { class: 'primary', text: 'Turn off and erase server copy', onclick: () => close('erase') }))]); if (!choice) return; try { await core('sync.leave', { erase: choice === 'erase' }); syncState = { enabled: false }; historySyncState = (await core('historySync.status')).state; renderSyncBadge(); render(); } catch (e) { fail(e); } } }))),
        el('p', { class: 'small muted', text: 'Anyone with the code can read your synced library and any separate history vault you explicitly enable. Keep it like a password.' }), codeBox);
    }
    b.append(el('h2', { text: 'Listening history sharing' }));
    const historyPanel = el('div', { class: 'panel' });
    historyPanel.append(
      el('p', { class: 'muted', text: 'Optional, separately encrypted sharing of up to 300 recent YouTube plays. Local-file entries and listening statistics stay on this computer. Each device must opt in.' })
    );
    if (!st.enabled) {
      historyPanel.append(
        el('p', { class: 'muted', text: 'Turn on library Sync first. History sharing uses a separate encrypted vault and remains off by default.' })
      );
    } else if (!historySyncState.enabled) {
      historyPanel.append(
        historySyncState.lastError ? el('p', { class: 'err', text: historySyncState.lastError }) : null,
        el('p', { class: 'muted', text: 'History is local on this computer until you enable sharing. Enabling uploads the current recent YouTube history.' }),
        el('button', { class: 'primary', text: historySyncing ? 'Enabling…' : 'Enable history sharing on this computer', disabled: historySyncing, onclick: async () => {
          const yes = await confirmBox('Enable history sharing?', 'Upload this computer’s current recent YouTube listening history to a separate encrypted vault. Local-file tracks and listening statistics are excluded. Turning sharing off later does not erase the uploaded copy.', 'Enable sharing');
          if (!yes) return;
          try {
            await core('historySync.enable');
            await syncHistoryNow(false);
            render();
          } catch (error) { fail(error); }
        } })
      );
    } else {
      historyPanel.append(
        el('p', {}, el('b', { text: 'Sharing is on' })),
        el('p', { class: 'muted', text: 'Last synced ' + (historySyncState.lastSync ? new Date(historySyncState.lastSync).toLocaleString() : 'not yet') }),
        historySyncState.lastError ? el('p', { class: 'err', text: historySyncState.lastError }) : null,
        el('div', { class: 'row' },
          el('button', { class: 'primary', text: historySyncing ? 'Syncing…' : 'Sync history now', disabled: historySyncing, onclick: async () => { await syncHistoryNow(false); render(); } }),
          el('button', { text: 'Turn off on this computer', disabled: historySyncing, onclick: async () => { try { await core('historySync.disable'); historySyncState = (await core('historySync.status')).state; render(); } catch (error) { fail(error); } } }),
          el('button', { text: 'Erase shared history copy', disabled: historySyncing, onclick: async () => {
            const yes = await confirmBox('Erase shared history?', 'Permanently delete the separate history vault. Local history stays on this computer. Other devices must turn sharing off and explicitly enable it again before creating a new shared copy.', 'Erase shared copy');
            if (!yes) return;
            try { await core('historySync.erase'); const state = await core('historySync.status'); historySyncState = state.state; render(); }
            catch (error) { fail(error); }
          } })
        ),
        el('p', { class: 'small muted', text: 'Turning sharing off stops future uploads from this computer but does not erase the server copy. Erasing it is a separate action.' })
      );
    }
    b.append(historyPanel);
        b.append(el('h2', { text: 'Accounts' }), actionRow('BetterYTS account', 'Not needed. Everything works without signing in.', el('span', { class: 'muted', text: 'None' })), actionRow('Google / YouTube', 'Read-only import of your YouTube playlists and likes lives in the Android app and syncs here.', planned('Android app')));
  },
  integrations(b) { b.append(el('p', { class: 'muted', text: 'Integrations have their own page with each one\'s status and permissions.' }), el('button', { class: 'primary', text: 'Open Integrations', onclick: () => go('integrations') })); },
  notifications(b) {
    b.append(el('h2', { style: 'margin-top:0', text: 'Notifications' }),
      toggleRow('Song change notifications', 'A system notification when a new song starts while the window isn\'t focused.', prefs.notify !== false, (v) => { prefs.notify = v; savePrefs(); applyBehaviour(); }),
      actionRow('New releases from followed artists', 'Notifications for new songs from artists you follow.', planned()));
  },
  async desktop(b) {
    const auto = await invoke('get_autostart').catch(() => null);
    b.append(el('h2', { style: 'margin-top:0', text: 'Desktop' }),
      toggleRow('Keep playing in the tray when closed', 'Closing the window hides it to the system tray. Quit from the tray or File › Quit.', prefs.closeToTray, (v) => { prefs.closeToTray = v; savePrefs(); applyBehaviour(); }),
      toggleRow('Launch at login', auto === null ? 'Not available on this system.' : 'Start BetterYTS Music when you sign in.', auto, async (v, box) => { try { await invoke('set_autostart', { on: v }); toast(v ? 'Starts at login' : 'Won\'t start at login'); } catch (e) { box.checked = !v; fail(e); } }),
      toggleRow('Global shortcuts', 'Ctrl+Alt+P play/pause, Ctrl+Alt+→ next, Ctrl+Alt+← previous, even when the app is in the background.', prefs.hotkeys, async (v, box) => { try { await invoke('set_global_hotkeys', { on: v }); prefs.hotkeys = v; savePrefs(); toast(v ? 'Global shortcuts on' : 'Global shortcuts off'); } catch (e) { box.checked = !v; toast(`Couldn't register shortcuts: ${e}`); } }),
      actionRow('Mini player', 'A small always-on-top window with the player. Ctrl+M or View › Mini player.', el('button', { text: 'Open mini player', onclick: () => toggleMini(true) })),
      actionRow('Media keys', 'Play/pause/next/previous keys and the system media overlay (MPRIS on Linux, media controls on Windows).', el('span', { class: 'muted', text: 'Always on' })),
      actionRow('Desktop widgets', '', planned()));
    b.append(el('h2', { text: 'Keyboard' }), el('div', { class: 'panel small' }, [
      ['Space', 'Play / pause'], ['Shift+← / Shift+→', 'Previous / next'], ['← / →', 'Seek 10 seconds'], ['↑ / ↓', 'Volume'], ['L', 'Like'], ['/ or Ctrl+F', 'Search'],
      ['Ctrl+1', 'Home'], ['Ctrl+,', 'Settings'], ['Ctrl+M', 'Mini player'], ['Ctrl+Y', 'Lyrics'], ['Alt+← / Alt+→', 'Back / forward'], ['Esc', 'Close menus, leave full player'],
    ].map(([k, v]) => el('div', { class: 'setting' }, el('code', { text: k }), el('span', { class: 'muted', text: v })))));
  },
  privacy(b) {
    b.append(el('h2', { style: 'margin-top:0', text: 'Privacy' }), el('p', { text: 'No account, no ads, no analytics. Your library and history are stored on this computer; listening history stays local unless you enable separate encrypted history sharing. Local-file plays and listening statistics remain local.' }),
      el('ul', { class: 'muted' }, el('li', { text: 'Searches and pages: the BetterYTS API (yts.foulfoxhacks.dev). No ID or account is sent.' }), el('li', { text: 'Playback: YouTube, through the no-cookie embedded player.' }), el('li', { text: 'Radio song lists: YouTube Music.' }), el('li', { text: 'Lyrics (if on): LRCLIB. SponsorBlock/DeArrow/dislike counts (if on): through BetterYTS.' }), el('li', { text: 'Sync (if on): an encrypted blob the server can\'t read.' }), el('li', { text: 'ListenBrainz (if connected): the songs you finish.' })),
      actionRow('Listening stats', 'The numbers behind Insights, Made for you and smart playlists.', el('button', { text: 'Clear stats', onclick: async () => { if (await confirmBox('Clear listening stats?', 'Insights and play counts start over. Your history and likes stay.', 'Clear')) libOp('library.clearStats', {}, 'Stats cleared'); } })),
      actionRow('Privacy policy', '', el('button', { text: 'Read online', onclick: () => openLink('https://yts.foulfoxhacks.dev/privacy.html') })));
  },
  async developer(b) {
    const d = await core('diagnostics.get').catch((e) => ({ error: e.message }));
    b.append(el('h2', { style: 'margin-top:0', text: 'Diagnostics' }), el('p', { class: 'muted', text: 'Recent BetterYTS API requests: method, path, status and time only. No search words, tokens or IDs.' }));
    if (d.error) { b.append(el('p', { class: 'err', text: d.error })); return; }
    b.append(el('p', { text: `Core ${d.coreVersion} · ${APP_VERSION}` }));
    if (d.summary) b.append(el('div', { class: 'panel' }, Object.entries(d.summary).map(([k, v]) => el('div', { class: 'setting' }, el('span', { text: k }), el('code', { text: typeof v === 'object' ? JSON.stringify(v) : String(v) })))));
    const reqs = (d.requests || []).slice(-30).reverse();
    b.append(el('h2', { text: 'Recent requests' }), reqs.length ? el('div', { class: 'panel small' }, reqs.map((r) => el('div', { class: 'setting' }, el('code', { text: `${r.method || ''} ${r.path || r.endpoint || ''}` }), el('span', { class: 'muted', text: [r.status, r.ms != null ? `${r.ms} ms` : null, r.code].filter(Boolean).join(' · ') })))) : el('p', { class: 'muted', text: 'No requests yet.' }),
      el('div', { class: 'row', style: 'margin-top:10px' }, el('button', { text: 'Copy report', onclick: () => copy(JSON.stringify(d, null, 2), 'Diagnostics copied') }), el('button', { text: 'Clear', onclick: async () => { await core('diagnostics.clear').catch(() => {}); render(); } })));
  },
  about(b) {
    b.append(el('img', { src: 'logo.png', alt: 'BetterYTS', style: 'width:240px;border-radius:16px' }),
      el('p', {}, el('b', { text: `BetterYTS Music · ${APP_VERSION}` })),
      el('p', { text: 'By FoulFoxHacks. Search and pages come from the BetterYTS API; songs play through YouTube\'s official embedded player.' }),
      el('p', { class: 'muted', text: 'Thanks to the projects whose public services and ideas BetterYTS builds on: SponsorBlock, DeArrow, Return YouTube Dislike, LRCLIB, ListenBrainz.' }),
      el('div', { class: 'row' }, el('button', { text: 'Website', onclick: () => openLink('https://yts.foulfoxhacks.dev') }), el('button', { text: 'Source code', onclick: () => openLink('https://github.com/foulfoxhacks/betteryts-music') }), el('button', { text: 'Run setup again', onclick: () => onboarding(0) })));
  },
};
async function mergePlaylists() {
  const pick = (title) => modal((close) => [el('h2', { text: title }), ...library.playlists.map((p) => el('div', { class: 'setting', style: 'cursor:pointer', onclick: () => close(p.id) }, el('b', { text: p.name }), el('span', { class: 'muted', text: `${p.tracks.length} songs` })))]);
  const target = await pick('Merge into…'); if (!target) return;
  const source = await pick('…the songs from'); if (!source || source === target) return;
  const del = await confirmBox('Delete the source playlist?', 'After merging, delete the playlist the songs came from?', 'Delete it', 'Keep it');
  libOp('library.mergePlaylists', { target, source, deleteSource: !!del }, (n) => n == null ? 'Could not merge these playlists. The source was kept.' : 'Merged');
}

// ---------- first-run onboarding ----------
async function onboarding(step = 0) {
  const steps = ['welcome', 'look', 'taste', 'bring', 'desktop', 'done'];
  const tastes = new Set(prefs.tastes || []);
  while (step < steps.length) {
    const id = steps[step];
    const r = await modal((close) => {
      const nav = (nextLabel = 'Next') => el('div', { class: 'row', style: 'justify-content:space-between;margin-top:18px' }, el('span', { class: 'muted small', text: `${step + 1} / ${steps.length}` }), el('div', { class: 'row' }, step > 0 ? el('button', { text: 'Back', onclick: () => close('back') }) : el('button', { text: 'Skip setup', onclick: () => close('skip') }), el('button', { class: 'primary', text: nextLabel, onclick: () => close('next') })));
      if (id === 'welcome') return [el('img', { src: 'logo.png', alt: 'BetterYTS', style: 'width:220px;border-radius:16px' }), el('h2', { text: 'Welcome to BetterYTS Music' }), el('p', { text: 'Free music, no account, no ads, no tracking. Songs play through YouTube\'s official player; everything you build stays on this computer unless you turn on encrypted sync.' }), nav('Get started')];
      if (id === 'look') return [el('h2', { text: 'Pick a look' }), el('div', { class: 'chips' }, settings.themes.map((t) => el('button', { class: 'chip' + (settings.theme === t.id ? ' on' : ''), text: t.name, onclick: async (e) => { try { settings = await core('settings.theme', { theme: t.id }); applyTheme(); e.target.parentNode.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === e.target)); } catch (x) { fail(x); } } }))), nav()];
      if (id === 'taste') return [el('h2', { text: 'What do you like?' }), el('p', { class: 'muted', text: 'Pick a few. Home uses them until it learns from what you play.' }), el('div', { class: 'chips' }, GENRES.map((g) => el('button', { class: 'chip' + (tastes.has(g) ? ' on' : ''), text: g, onclick: (e) => { tastes.has(g) ? tastes.delete(g) : tastes.add(g); e.target.classList.toggle('on', tastes.has(g)); } }))), nav()];
      if (id === 'bring') {
        const code = el('input', { type: 'text', placeholder: 'BTS1-… sync code (optional)', style: 'width:100%' });
        return [el('h2', { text: 'Bring your music' }), el('p', { class: 'muted', text: 'Already use BetterYTS on your phone or the website? Join with your sync code, or import a backup file. You can do this later in Settings.' }), code,
          el('div', { class: 'row', style: 'margin-top:8px' }, el('button', { text: 'Join sync', onclick: async () => { try { const x = await core('sync.join', { code: code.value }); library = x.result.library; renderSide(); toast('Synced'); } catch (e) { fail(e); } } }), el('button', { text: 'Import backup file…', onclick: importBackup })), nav()];
      }
      if (id === 'desktop') return [el('h2', { text: 'Desktop behaviour' }),
        toggleRow('Keep playing in the tray when closed', '', prefs.closeToTray, (v) => { prefs.closeToTray = v; }),
        toggleRow('Song change notifications', '', prefs.notify !== false, (v) => { prefs.notify = v; }),
        toggleRow('Global shortcuts (Ctrl+Alt+P / → / ←)', '', prefs.hotkeys, (v) => { prefs.hotkeys = v; }),
        toggleRow('Launch at login', '', false, (v) => { invoke('set_autostart', { on: v }).catch(fail); }), nav()];
      return [el('h2', { text: 'You\'re set' }), el('p', { text: 'Search anything from the bar at the top, right-click songs for more, and press Ctrl+M for the mini player.' }), nav('Start listening')];
    });
    if (r === 'skip' || r === undefined) break;
    if (r === 'back') { step = Math.max(0, step - 1); continue; }
    step++;
  }
  prefs.tastes = [...tastes]; prefs.onboarded = true; savePrefs(); applyBehaviour();
  if (route.view === 'home') render();
}

// ---------- top bar: search with suggestions and link paste ----------
let suggestTimer = 0, suggestSel = -1, suggestGen = 0;
const looksLikeLink = (q) => /youtu|foulfoxhacks\.dev/.test(q);
async function runSearch(q) {
  q = q.trim(); if (!q) return;
  clearTimeout(suggestTimer); suggestGen++; // suggestions still on their way mustn't reopen the list
  $('suggest').hidden = true;
  if (looksLikeLink(q)) {
    try {
      const link = await core('resolveLink', { text: q });
      if (link?.linkType === 'video') { const t = await core('video', { id: link.id }); playList([t]); return; }
      if (link?.linkType === 'playlist') { go('playlist', link.id); return; }
      if (link?.linkType === 'artist') { go('artist', link.id); return; }
      if (link?.linkType === 'search') { go('search', { q: link.query }); return; }
      toast('That link isn\'t a song, playlist or artist');
    } catch (e) { fail(e); }
    return;
  }
  go('search', { q });
}
$('q').addEventListener('input', () => {
  clearTimeout(suggestTimer); suggestSel = -1;
  const q = $('q').value.trim(), gen = ++suggestGen;
  if (!q || looksLikeLink(q)) { $('suggest').hidden = true; return; }
  suggestTimer = setTimeout(async () => {
    try {
      const list = await core('suggest', { query: q });
      if (gen !== suggestGen || $('q').value.trim() !== q || document.activeElement !== $('q')) return;
      const ul = $('suggest'); ul.replaceChildren(...list.slice(0, 8).map((s) => el('li', { text: s, onmousedown: (e) => { e.preventDefault(); $('q').value = s; runSearch(s); } })));
      ul.hidden = !list.length;
    } catch (e) { $('suggest').hidden = true; }
  }, 180);
});
$('q').addEventListener('keydown', (e) => {
  const items = [...$('suggest').querySelectorAll('li')];
  if (e.key === 'ArrowDown' && items.length) { e.preventDefault(); suggestSel = (suggestSel + 1) % items.length; items.forEach((li, i) => li.classList.toggle('on', i === suggestSel)); }
  else if (e.key === 'ArrowUp' && items.length) { e.preventDefault(); suggestSel = (suggestSel - 1 + items.length) % items.length; items.forEach((li, i) => li.classList.toggle('on', i === suggestSel)); }
  else if (e.key === 'Enter') { if (suggestSel >= 0 && items[suggestSel]) $('q').value = items[suggestSel].textContent; runSearch($('q').value); }
  else if (e.key === 'Escape') { $('suggest').hidden = true; $('q').blur(); }
});
$('q').addEventListener('blur', () => setTimeout(() => { $('suggest').hidden = true; }, 120));

// ---------- wiring ----------
function toggleMini(on) { invoke('set_mini', { on: on ?? !document.body.classList.contains('mini') }).catch(fail); }
function toggleFull() { document.body.classList.toggle('full'); if (document.body.classList.contains('full') && prefs.hideRight) document.body.classList.remove('noright'); else applyLayout(); }
$('play').onclick = togglePlay; $('next').onclick = () => next(true); $('prev').onclick = previous;
$('shuffle').onclick = () => queueOp('queue.shuffle', {}, null);
$('repeat').onclick = () => queueOp('queue.repeat', {}, null);
$('like').onclick = () => queue.current && toggleFav(queue.current);
$('bar-like').onclick = () => queue.current && toggleFav(queue.current);
$('dislike').onclick = () => queue.current && toggleDislike(queue.current);
$('add-to').onclick = () => queue.current && addToPlaylist(queue.current);
$('radio').onclick = () => { const t = queue.current; if (t) startStation('track', t.id, t.title, art(t), t); };
$('share').onclick = () => queue.current && shareTrack(queue.current);
$('back').onclick = back; $('forward').onclick = forward;
$('collapse').onclick = () => { prefs.collapsed = !prefs.collapsed; savePrefs(); applyLayout(); };
$('new-playlist').onclick = newPlaylist;
$('open-settings').onclick = () => go('settings');
$('avatar').onclick = () => go('profile');
$('toggle-right').onclick = () => { prefs.hideRight = !prefs.hideRight; savePrefs(); applyLayout(); };
$('full').onclick = toggleFull;
$('mini').onclick = () => toggleMini();
$('bar-art').onclick = toggleFull; $('bar-art').style.cursor = 'pointer';
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { hideCtx(); leaveFull(); }
  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); back(); return; }
  if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); forward(); return; }
  if (e.ctrlKey || e.metaKey) {
    const k = e.key.toLowerCase();
    if (k === 'f') { e.preventDefault(); $('q').focus(); $('q').select(); } else if (k === '1') { e.preventDefault(); go('home'); } else if (k === ',') { e.preventDefault(); go('settings'); }
    return; // the native menu handles the other Ctrl shortcuts
  }
  if (e.target.matches('input, select, textarea') || !$('modal').hidden) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowRight' && e.shiftKey) next(true);
  else if (e.key === 'ArrowLeft' && e.shiftKey) previous();
  else if (e.key === 'ArrowRight' && ytReady) seekTo(position + 10);
  else if (e.key === 'ArrowLeft' && ytReady) seekTo(Math.max(0, position - 10));
  else if (e.key === 'ArrowUp') { e.preventDefault(); nudgeVolume(50); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); nudgeVolume(-50); }
  else if (e.key === 'l' || e.key === 'L') $('like').click();
  else if (e.key === '/') { e.preventDefault(); $('q').focus(); }
});
listen('media-control', (e) => {
  const a = e.payload;
  if (a === 'toggle') togglePlay(); else if (a === 'play' && ytReady && !playing) togglePlay(); else if (a === 'pause' && ytReady && playing) togglePlay();
  else if (a === 'next') next(true); else if (a === 'previous') previous();
});
listen('mini', (e) => { document.body.classList.toggle('mini', !!e.payload); });
listen('menu', (e) => {
  const id = e.payload;
  if (id.startsWith('go:')) { const v = id.slice(3); if (v === 'diagnostics') go('settings', 'developer'); else go(v); return; }
  ({
    'import-backup': importBackup, 'export-backup': exportBackup, settings: () => go('settings'),
    toggle: togglePlay, next: () => next(true), previous, shuffle: () => $('shuffle').click(), repeat: () => $('repeat').click(),
    radio: () => $('radio').click(), 'vol-up': () => nudgeVolume(50), 'vol-down': () => nudgeVolume(-50), like: () => $('like').click(),
    lyrics: () => go('lyrics'), compact: () => $('collapse').click(), fullscreen: toggleFull, about: () => go('settings', 'about'),
  })[id]?.();
});

(async function start() {
  const updateMode = () => {
    const video = prefs.playerMode !== 'song';
    document.body.classList.toggle('song-mode', !video);
    $('mode-song').setAttribute('aria-pressed', String(!video));
    $('mode-video').setAttribute('aria-pressed', String(video));
  };
  for (const mode of ['song', 'video']) $('mode-' + mode).onclick = () => { prefs.playerMode = mode; savePrefs(); updateMode(); };
  updateMode();
  applyLayout();
  if (prefs.name) $('avatar').textContent = prefs.name[0].toUpperCase();
  try {
    [library, settings] = await Promise.all([core('library.get'), core('settings.get')]);
    applyTheme();
    queue = await core('queue.get');
    if (!queue.tracks.length) {
      try {
        const saved = JSON.parse(localStorage.getItem('playQueue') || 'null');
        if (saved?.tracks?.length) queue = await core('queue.restoreSnapshot', saved);
      } catch (e) { /* an old or corrupt snapshot is optional */ }
    }
    const st = await core('stations.list'); if (queue.current) station = st.current;
  } catch (e) { fail(e); }
  renderSide(); renderNow(); renderRight();
  // Persistent playback: cue (don't autoplay) the last song where it was left.
  if (queue.current && prefs.resumeOnStart !== false) { const r = prefs.resume; load(queue.current.id, false, r && r.id === queue.current.id ? r.pos : 0); }
  applyBehaviour();
  syncState = await core('sync.status').catch(() => ({ enabled: false })); renderSyncBadge();
  const historyStatus = await core('historySync.status').catch(() => ({ librarySyncEnabled: false, state: { enabled: false } }));
  historySyncState = historyStatus.state || { enabled: false };
  historySyncState.librarySyncEnabled = historyStatus.librarySyncEnabled;
  syncNow(true);
  if (historySyncState.enabled) syncHistoryNow(true);
  go(prefs.startPage && views[prefs.startPage] ? prefs.startPage : 'home');
  setTimeout(() => $('splash').classList.add('gone'), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1100);
  if (!prefs.onboarded) setTimeout(() => onboarding(0), 1200);
})();
