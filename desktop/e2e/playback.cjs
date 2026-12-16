// Desktop playback end-to-end test: the real UI (desktop/ui) and the real core (core/examples/ui_harness.rs),
// with a fake YouTube player that reports playing / ended / errors on demand. No network needed.
//   cargo run --manifest-path core/Cargo.toml --example ui_harness -- desktop/ui <empty data dir> &
//   node desktop/e2e/playback.cjs        (BTM_HARNESS_URL overrides http://127.0.0.1:8766)
const { chromium } = require('playwright');
const fakeYT = `
window.__loads = []; window.__seeks = []; window.__stops = 0;
window.YT = { Player: function (id, o) {
  const self = this; let vid = null, state = -1, t = 0;
  const set = (s) => { state = s; o.events.onStateChange({ data: s }); };
  window.__end = () => { t = 200; set(0); };
  window.__err = (c) => o.events.onError({ data: c });
  window.__at = (s) => { t = s; };
  this.loadVideoById = (x) => { vid = x.videoId; t = x.startSeconds || 0; __loads.push(vid); setTimeout(() => set(1), 60); };
  this.cueVideoById = (x) => { vid = x.videoId; t = x.startSeconds || 0; __loads.push('cue:' + vid); setTimeout(() => set(5), 60); };
  this.getVideoData = () => ({ video_id: vid, title: vid });
  this.playVideo = () => set(1); this.pauseVideo = () => set(2);
  this.seekTo = (s) => { t = s; __seeks.push(s); };
  this.stopVideo = () => { __stops++; set(-1); };
  ['setVolume','setPlaybackRate','destroy','mute','unMute','loadModule','unloadModule','setOption'].forEach((m) => this[m] = () => {});
  this.getCurrentTime = () => t; this.getDuration = () => 200; this.getPlayerState = () => state;
  this.getVolume = () => 100; this.isMuted = () => false; this.getOptions = () => []; this.getOption = () => null;
  setTimeout(() => o.events.onReady(), 50);
} };
setTimeout(() => window.onYouTubeIframeAPIReady(), 0);`;
const T = (n) => ({ id: ('trk' + n).padEnd(11, 'x'), title: 'Song ' + n, artist: 'Tester', durationSeconds: 200 });
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1360, height: 860 } });
  const log = [];
  p.on('pageerror', (e) => log.push('PAGEERROR ' + e.message));
  await p.route(/^https:\/\//, (r) => r.fulfill({ status: 404, body: '' }));
  await p.route('**/iframe_api', (r) => r.fulfill({ body: fakeYT, contentType: 'text/javascript' }));
  await p.addInitScript(() => {
    localStorage.setItem('prefs', JSON.stringify({ onboarded: true, tastes: ['Pop'], autoplay: false }));
    window.__toasts = []; window.__errs = [];
    const stub = { get_autostart: false, discord_default_id: '', now_playing_file: '/tmp/np.txt' };
    window.__TAURI__ = { core: { invoke: async (cmd, a) => {
      if (cmd !== 'core_call') return stub[cmd] ?? null;
      const r = await (await fetch('/call', { method: 'POST', body: JSON.stringify(a) })).text();
      try { const j = JSON.parse(r); if (!j.ok) window.__errs.push(`${a.method}: ${j.error}`); } catch (e) {}
      return r;
    } }, event: { listen: async () => () => {} } };
    document.addEventListener('DOMContentLoaded', () => new MutationObserver(() => { const t = document.getElementById('toast').textContent; if (t && window.__toasts.at(-1) !== t) window.__toasts.push(t); }).observe(document.getElementById('toast'), { childList: true, characterData: true, subtree: true }));
  });
  const W = (ms = 700) => p.waitForTimeout(ms * (Number(process.env.BTM_E2E_SLOW) || 1));
  const cur = () => p.evaluate(() => queue.current?.id);
  const check = (name, ok, extra = '') => log.push((ok ? 'ok   ' : 'FAIL ') + name + (extra ? '  [' + extra + ']' : ''));
  await p.goto((process.env.BTM_HARNESS_URL || 'http://127.0.0.1:8766') + '/index.html'); await W(2500);
  const tracks = [T(1), T(2), T(3)];
  await p.evaluate((t) => playList(t), tracks); await W(1200);
  check('plays first', (await cur()) === T(1).id, await cur());
  await p.evaluate(() => __end()); await W(1200);
  check('auto-advance on end', (await cur()) === T(2).id, await cur());
  const hist = await p.evaluate(() => library.history.map((t) => t.id));
  check('history records plays', hist.includes(T(1).id) && hist.includes(T(2).id), hist.join(','));
  check('recent sidebar filled', (await p.locator('#side-recent li img').count()) >= 2);
  // previous: early in song -> previous track; later -> restart
  await p.evaluate(() => __at(30)); await W(700);
  await p.click('#prev'); await W(900);
  check('previous after 4s restarts song', (await cur()) === T(2).id && (await p.evaluate(() => __seeks.at(-1))) === 0);
  await p.evaluate(() => __at(1)); await W(700);
  await p.click('#prev'); await W(1200);
  check('previous early goes back', (await cur()) === T(1).id, await cur());
  // repeat one: ends twice, stays
  await p.click('#repeat'); await W(500); await p.click('#repeat'); await W(700);
  const rep = await p.evaluate(() => queue.repeat);
  const n0 = await p.evaluate(() => __loads.length);
  await p.evaluate(() => __end()); await W(1200); await p.evaluate(() => __end()); await W(1200);
  const n1 = await p.evaluate(() => __loads.length);
  check('repeat one replays twice', rep === 'one' && (await cur()) === T(1).id && n1 - n0 === 2, `repeat=${rep} loads+${n1 - n0}`);
  // user Next during repeat one moves on
  await p.click('#next'); await W(1200);
  check('Next with repeat-one moves on', (await cur()) === T(2).id, await cur());
  // repeat off -> end of queue
  await p.click('#repeat'); await W(700);
  check('repeat back to off', (await p.evaluate(() => queue.repeat)) === 'off');
  await p.evaluate(() => __end()); await W(1200); await p.evaluate(() => __end()); await W(1500);
  check('stops at end of queue', (await cur()) === T(3).id && (await p.evaluate(() => __toasts.includes('End of the queue'))), (await cur()) + ' ' + JSON.stringify(await p.evaluate(() => __toasts.slice(-3))));
  // Play after the end replays the song; turning on repeat-all then wraps when it ends
  await p.click('#play'); await W(500);
  check('Play after end replays', (await p.evaluate(() => playing)) === true);
  await p.click('#repeat'); await W(700);
  await p.evaluate(() => __end()); await W(1500);
  check('repeat all wraps', (await p.evaluate(() => queue.repeat)) === 'all' && (await cur()) === T(1).id, await cur());
  await p.click('#repeat'); await W(500); await p.click('#repeat'); await W(500);
  // dislike skip
  await p.evaluate((t) => playList(t), [T(4), T(5)]); await W(1200);
  await p.click('#right button:has-text("Dislike")'); await W(800);
  const afterDis = await cur();
  check('dislike moves on', afterDis === T(5).id, afterDis);
  await p.evaluate((t) => playList(t), [T(4), T(6)]); await W(1500);
  check('disliked song skipped on start', (await cur()) === T(6).id, await cur());
  // double error -> one retry -> skip
  await p.evaluate((t) => playList(t), [T(7), T(8)]); await W(1200);
  await p.evaluate(() => { __err(150); __err(150); }); await W(2000);
  check('unplayable song skipped once', (await cur()) === T(8).id, await cur());
  // pause / resume
  await p.click('#play'); await W(400);
  check('pause', (await p.evaluate(() => playing)) === false);
  await p.click('#play'); await W(400);
  check('resume', (await p.evaluate(() => playing)) === true);
  // reload page: queue restored paused at same song
  await p.reload(); await W(3000);
  check('restore after reload (cued, paused)', (await cur()) === T(8).id && (await p.evaluate(() => __loads.at(-1))) === 'cue:' + T(8).id && !(await p.evaluate(() => playing)), (await cur()) + ' ' + (await p.evaluate(() => __loads.join(','))));
  await p.click('#play'); await W(600);
  check('play after restore', (await p.evaluate(() => playing)) === true);
  // remove the playing song -> next song plays
  await p.evaluate((t) => playList(t), [T(10), T(11), T(12)]); await W(1200);
  await p.evaluate(() => removeFromQueue(queue.position)); await W(1200);
  check('remove playing song plays next', (await cur()) === T(11).id && (await p.evaluate(() => __loads.at(-1))) === T(11).id && (await p.evaluate(() => playing)), await p.evaluate(() => __loads.slice(-2).join(',')));
  await p.evaluate(() => jump(1)); await W(1200);
  check('jump in queue', (await cur()) === T(12).id);
  let st = await p.evaluate(() => __stops);
  await p.evaluate(() => removeFromQueue(queue.position)); await W(1200);
  check('remove last playing song stops (cued, paused)', (await cur()) === T(11).id && (await p.evaluate(() => __loads.at(-1))) === 'cue:' + T(11).id && !(await p.evaluate(() => playing)) && (await p.evaluate(() => __stops)) > st, await p.evaluate(() => __loads.slice(-2).join(',')));
  st = await p.evaluate(() => __stops);
  await p.evaluate(() => removeFromQueue(0)); await W(1000);
  check('remove only song stops the player', !(await cur()) && !(await p.evaluate(() => playing)) && (await p.evaluate(() => __stops)) > st);
  // the same song twice: removing the playing (last) copy still stops
  await p.evaluate((t) => playList(t, 1), [T(16), T(16)]); await W(1200);
  st = await p.evaluate(() => __stops);
  await p.evaluate(() => removeFromQueue(queue.position)); await W(1200);
  check('remove last duplicate stops', (await p.evaluate(() => queue.position)) === 0 && !(await p.evaluate(() => playing)) && (await p.evaluate(() => __stops)) > st);
  // remove a different song leaves playback alone
  await p.evaluate((t) => playList(t), [T(13), T(14), T(15)]); await W(1200);
  const nl = await p.evaluate(() => __loads.length);
  await p.evaluate(() => removeFromQueue(2)); await W(900);
  check('remove other song keeps playing', (await cur()) === T(13).id && (await p.evaluate(() => __loads.length)) === nl);
  // sleep timer: end of song
  await p.evaluate(() => { sleepEndOfSong = true; }); await p.evaluate(() => __end()); await W(1200);
  check('sleep at end of song stops', (await cur()) === T(13).id && (await p.evaluate(() => __loads.length)) === nl);
  // space toggles, shift+right skips
  await p.click('#play'); await W(400); await p.click('body', { position: { x: 600, y: 700 } }).catch(() => {});
  const before = await p.evaluate(() => playing); await p.keyboard.press('Space'); await W(400);
  check('Space toggles', (await p.evaluate(() => playing)) !== before);
  await p.keyboard.press('Shift+ArrowRight'); await W(1200);
  check('Shift+Right next', (await cur()) === T(14).id, await cur());
  // shuffle keeps current song and all songs
  await p.evaluate((t) => playList(t), [T(20), T(21), T(22), T(23), T(24), T(25)]); await W(1200);
  await p.click('#shuffle'); await W(900);
  const sq = await p.evaluate(() => ({ cur: queue.current.id, ids: queue.tracks.map((t) => t.id).sort(), sh: queue.shuffle, pos: queue.position }));
  check('shuffle keeps current + all songs', sq.sh && sq.cur === T(20).id && sq.ids.length === 6 && sq.ids[0] === T(20).id, JSON.stringify(sq));
  const seen = new Set([await cur()]); for (let i = 0; i < 5; i++) { await p.evaluate(() => __end()); await W(900); seen.add(await cur()); }
  check('shuffle plays every song once', seen.size === 6, seen.size + '');
  // layouts: every mix of window size, collapsed sidebar, hidden panel and mini player
  const box = (s) => p.evaluate((q) => { const r = document.querySelector(q).getBoundingClientRect(); return { l: r.left, r: r.right, w: r.width, h: r.height, b: r.bottom }; }, s);
  const layout = (o) => p.evaluate((x) => { Object.assign(prefs, x); applyLayout(); }, o);
  for (const [width, side] of [[1360, 232], [820, 64]]) {
    await p.setViewportSize({ width, height: 600 });
    await layout({ collapsed: false, hideRight: true });
    check(`${width}px, panel hidden: sidebar and page widths`, (await box('#side')).w === side && (await box('#main')).w === width - side, JSON.stringify([await box('#side'), await box('#main')]));
    await layout({ hideRight: false });
    const ends = await p.evaluate(() => [document.querySelector('.bar-mid').getBoundingClientRect().right, document.querySelector('#speed').getBoundingClientRect().left, document.querySelector('#mini').getBoundingClientRect().right]);
    check(`${width}px: player bar controls don't overlap`, ends[0] <= ends[1] && ends[2] <= width, ends.join(','));
  }
  await layout({ collapsed: true, hideRight: true });
  await p.setViewportSize({ width: 340, height: 330 }); await p.evaluate(() => document.body.classList.add('mini'));
  const mini = await box('.video-frame');
  check('mini player shows the video, sidebar collapsed and panel hidden', mini.w >= 200 && mini.h >= 200 && mini.r <= 340 && mini.b <= 330 - 84, JSON.stringify(mini));
  await p.evaluate(() => document.body.classList.remove('mini')); await p.setViewportSize({ width: 1360, height: 860 });
  await p.evaluate(() => { go('library'); go('queue'); toggleFull(); back(); });
  check('Back closes the full player and the hidden panel stays hidden', await p.evaluate(() => route.view === 'library' && !document.body.classList.contains('full') && document.body.classList.contains('noright')));
  const errs = await p.evaluate(() => __errs);
  log.push('--- core errors: ' + JSON.stringify(errs));
  log.push('--- toasts: ' + JSON.stringify(await p.evaluate(() => __toasts)));
  console.log(log.join('\n'));
  await b.close();
  const bad = log.filter((l) => l.startsWith('FAIL') || l.startsWith('PAGEERROR'));
  if (bad.length || errs.length) { console.error(`${bad.length} failing check(s)`); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
