# BetterYTS Music: implementation audit

A repository-aware map of the product direction (personalized music, discovery and social platform) against
what the code actually does today, per platform. The rule this audit enforces: **no control exists purely for
presentation**. A feature is either working, or shown in the app with a *Planned* / *Android app* /
*Not possible* label that does nothing.

Platforms: **Android** = `android/` (Kotlin/Compose), **Desktop** = `desktop/` (Tauri, Linux + Windows),
**Web** = the BetterYTS website (`foulfoxhacks/betteryts`, `web/`). All three share the Rust core in `core/`
(Android and desktop directly; the website has a JavaScript port of the sync and backup formats).

Legend: ✅ working · 🟡 partial (note says what's missing) · 🔵 labelled Planned in the app · ⛔ not possible
(and labelled so) · — not applicable

## 1. Layout

| Item | Android | Desktop | Web | Notes |
|---|---|---|---|---|
| Left navigation (Home, Explore, Search, Library, Stations, Queue, Lyrics, Insights, Listen together, Social, Integrations, Settings) | 🟡 bottom bar + screens | ✅ | 🟡 tabs | Phones use a bottom bar by convention. |
| Collapsible sidebar | — | ✅ | — | Desktop: « button, View › Compact, setting. |
| Customizable sidebar order | — | 🔵 | — | Home sections *are* customizable (below). |
| Profile entry | 🟡 About & personalize | ✅ local profile | — | No accounts by design. |
| Your playlists + recent plays in sidebar | — | ✅ | — | Right-click a playlist for its menu. |
| Quick-create playlist | ✅ | ✅ (+ in sidebar) | ✅ | |
| Right "music companion" panel with Now playing / Up next / Lyrics / Info tabs | 🟡 full-screen player | ✅ | 🟡 | Desktop panel is collapsible (▤). |
| Up-next recommendations / radio continuation | ✅ | ✅ | 🟡 | Autoplay via stations. |
| Full player | ✅ | ✅ (⛶) | ✅ | |
| Mini player, always on top | — | ✅ (Ctrl+M) | — | |

## 2. Home dashboard

| Section | Android | Desktop | Web |
|---|---|---|---|
| Greeting | ✅ | ✅ | — |
| Continue listening / jump back in | ✅ | ✅ | 🟡 |
| Recently played | ✅ | ✅ | ✅ |
| Daily mix (liked + recent, reshuffled daily) | 🟡 | ✅ | — |
| Made for you (stations from your top songs) | ✅ | ✅ | — |
| Picked for your taste (genres from onboarding) | 🟡 | ✅ | — |
| New releases, trending playlists (live YouTube search) | 🟡 | ✅ | 🟡 |
| Your stations | ✅ | ✅ | — |
| Smart playlists | ✅ | ✅ | ✅ |
| Artists you follow + their new songs (feed) | ✅ | ✅ | ✅ |
| Listening stats tiles | ✅ | ✅ | — |
| Moods | ✅ Explore | ✅ | — |
| Community activity | 🔵 | 🔵 (Social page) | — |
| Customize sections (show/hide, reorder) | ✅ Customize screen | ✅ | — |

Every Home section has a loading skeleton, an error state with *Try again*, and an empty state (or hides
itself when it has nothing to show).

## 3. Feature areas

### A. Discovery
- ✅ Search with suggestions, filters (all/songs/artists/playlists), top result, load more — all platforms.
- ✅ Paste a YouTube / YouTube Music / BetterYTS link to open it (core `resolveLink`).
- ✅ Explore by mood and genre — Android, desktop.
- ✅ Artist pages (banner, follow, radio, hide), playlist pages (save to library, like all, radio).
- ✅ DeArrow titles, hidden channels/words, hide artist — all platforms (synced).
- 🔵 Album pages: the BetterYTS API has no album endpoint yet. Album *playlists* work.

### B. Advanced player
- ✅ Queue: play next, add, reorder, remove, shuffle, repeat one/all, save as playlist, clear.
- ✅ Synced lyrics (LRCLIB), click a line to seek — all platforms.
- ✅ SponsorBlock music segments, user-chosen categories — all platforms.
- ✅ Speed, exponential volume, sleep timer (Android, desktop).
- ✅ Resume where you left off (desktop: cued, not autoplayed; Android: session restore).
- ✅ Return YouTube Dislike counts (Info tab).
- ✅ Captions selector and "captions on by default" — all platforms (desktop: Info tab).
- ✅ Playback error recovery — Android, desktop (see §8).
- ⛔ Crossfade, equalizer, compressor on YouTube songs: apps can't process the embedded player's audio. EQ/compressor/skip-silence work on **device files** in the Android app.
- 🔵 Per-app audio output device on desktop (system output is used).

### C. Smart library
- ✅ Liked songs, playlists (rename, duplicate, dedupe, merge, reorder, bulk add/remove), followed artists, history (remove/clear), dislikes.
- ✅ Smart playlists with a rule editor and live preview — Android, desktop, website.
- ✅ Backup/restore (merge, replace, sync modes; same file everywhere), native save/open dialogs on desktop.
- ✅ End-to-end encrypted sync (`BTS1-` code) across Android, desktop and website.
- ✅ Device files with BPM/key analysis — Android. 🔵 desktop local files. ⛔ offline downloads of YouTube songs.

### D. Stations
- ✅ Radio from a song, artist, YouTube playlist or your playlist; mixes Familiar / Balanced / Discover / Smart; learns from skips, finishes and dislikes; save, resume, delete — Android, desktop.
- 🟡 Website: radio continuation only.

### E. Insights
- ✅ Minutes, plays, songs, artists, streaks, hour-of-day chart, listener type, top artists/songs — Android, desktop. Worked out locally; never uploaded.

### F. Social
- ✅ Listen together on the local network (BTLink: Noise-encrypted, invite-only) — Android, desktop.
- ✅ Internet listening rooms — website.
- 🔵 Profiles, friends, activity feed, joining internet rooms from desktop. The Social page says so.

### G. Integrations (honest capability exposure)
The desktop **Integrations** page lists each one with status and "can see" permissions.

| Integration | Android | Desktop | Web |
|---|---|---|---|
| BetterYTS API (+ diagnostics) | ✅ | ✅ | ✅ |
| Encrypted sync | ✅ | ✅ | ✅ |
| ListenBrainz scrobbling (connect/disconnect) | ✅ | ✅ | — |
| VRChat ProTV playlist copy | ✅ | ✅ | ✅ |
| VRChat send to world | ✅ | labelled *Android app* | 🟡 |
| Spotify import | ✅ | labelled *Android app* (syncs over) | ✅ |
| YouTube account import (read-only) | ✅ | labelled *Android app* (syncs over) | — |
| Discord Rich Presence | — (Discord's mobile app has no third-party presence) | ✅ needs a Discord Application ID: built in when CI sets `BTM_DISCORD_CLIENT_ID`, otherwise pasted on the Integrations page | — |
| Now-playing text file for OBS / streamers | — | ✅ | — |
| Last.fm | 🔵 | 🔵 | — |

## 4. Desktop layer (Phase 4)

| Item | Status | Where |
|---|---|---|
| System tray (play/pause, next, previous, show, quit) | ✅ | `main.rs` `tray()` |
| Close to tray / background playback | ✅ setting | `set_behaviour` |
| Media keys + OS media overlay (MPRIS / Windows SMTC) | ✅ | souvlaki |
| Global shortcuts (Ctrl+Alt+P / → / ←) | ✅ opt-in | `set_global_hotkeys` |
| Song-change notifications (only when unfocused) | ✅ setting | `media_update` |
| Mini player, always on top | ✅ | `set_mini` |
| Launch at login | ✅ | `set_autostart` |
| Window size/position restore | ✅ | window-state plugin |
| Single instance (second launch focuses the window) | ✅ | single-instance plugin |
| Menu bar (File / Playback / View / Help) wired to the page | ✅ | `on_menu` → `menu` event |
| Native backup save/open dialogs | ✅ | `save_backup` / `open_backup` |
| External links (allow-listed https hosts only) | ✅ | `open_link` |
| Audio device selection | 🔵 system output is used | Settings › Audio |
| Album colours, ambient mode, start page, wheel volume | ✅ | Settings › Appearance / player bar |
| Desktop widgets | 🔵 | Settings › Desktop |

## 5. Onboarding and settings

- ✅ First run (desktop): welcome → theme → genres → bring your music (sync code / backup) → desktop behaviour → done. Re-run from Settings › About. Android has its own first-run and splash.
- ✅ Desktop settings categories: Appearance, Playback, Audio, Discovery, Library & backup, Accounts & sync, Integrations, Notifications, Desktop, Privacy, Developer (diagnostics), About.

## 6. Definition-of-done checklist (desktop)

- [x] Every nav item opens a working screen or a page that says it's planned (Social).
- [x] Every button calls the core or a native command; unbuilt ones render as *Planned* labels, not buttons.
- [x] Loading, empty and error states (with retry) on every network section.
- [x] Right-click menus on songs, playlists and stations.
- [x] Keyboard: Space, Shift+←/→, ←/→, ↑/↓, L, /, Ctrl+F, Ctrl+1, Ctrl+, , Alt+←/→, Esc; menu accelerators for the rest.
- [x] Playback persists across restarts (queue in the core, position in local storage).
- [x] YouTube embed stays visible and ≥ 200×200 in every layout, including the mini player.
- [x] Verified: Playwright run over all 29 screens with no script errors; the real app under Xvfb with the real core.

## 7. Ideas from community projects (ideas only, no code copied)

ReVanced is GPL-3.0 and Pear Desktop is MIT; BetterYTS takes **ideas**, never code. Already adopted:
SponsorBlock categories, Return YouTube Dislike, DeArrow, exponential volume, captions default, hide Shorts,
share-link cleaning, skip disliked, tray/media keys/mini player, lyrics. Worth doing next:

1. ~~Discord Rich Presence~~ — done (desktop).
2. **Album pages** once the BetterYTS API exposes them.
3. **Desktop local files** using the core's existing `analysis.file` (symphonia) for BPM/key.
4. **Internet rooms from desktop** (the website's room protocol already exists).
5. **Sidebar reordering** and **new-release notifications** for followed artists (feed diff on a timer).
6. **Last.fm** scrobbling alongside ListenBrainz.

## 8. Playback reliability

Both apps classify YouTube IFrame errors the same way (desktop: `desktop/ui/player-errors.js`, tested by
`player-errors.test.mjs` in CI; Android: `PlayerController.describe` / `isEmbedFailure`).

| Error | Meaning | Response |
|---|---|---|
| 2, 100, 101, 150, 152 | this song can never play in an embed | mark failed, say why, skip after 1.5 s |
| 5 and unknown codes | often temporary | desktop retries once at the same position, then skips |
| 153, player didn't start | affects every song | stop; never skip through the queue |
| 3 failures in a row / whole queue failed | likely network | stop skipping; Play or Next starts again |
| any error while following a room | not ours to act on | message only; the room keeps going |

- YouTube often reports one failure twice in the same instant: both apps count only the first report per
  load (before this, a failure could skip two songs and the three-in-a-row stop never held).
- A song restored paused at launch never skips or starts by itself when it fails; Play retries it, Next skips.
- Desktop: overlapping Next requests run in order, so the queue can't land on the wrong song.
- Desktop: 15 s start-up timeout, one automatic restart of the player, then Play restarts it on demand.
  Late callbacks for a previous song are ignored (load epoch + the player's current video ID).
- Android: 15 s start-up timeout, blocked-vs-failed states, an end-of-song watchdog, and the same "room
  member never skips" rule.
- Desktop: Play after the last song ended replays it, and its next end still advances the queue (the
  duplicate-"ended" guard clears when playback starts). Removing the playing song moves on to the next one;
  removing the last one stops.
- CI runs `desktop/e2e/playback.cjs` on every build (and gates the release): the real UI and the real core
  (`core/examples/ui_harness.rs`) with a fake YouTube player. It covers auto-advance, history, previous,
  repeat off/one/all, end of queue, dislike skip, double-error skip, pause/resume, restore after restart,
  queue removal, jump, sleep at end of song, Space / Shift+Right and shuffle.
- Verified on desktop with a scripted fake player (Playwright): retry, skip, three-in-a-row stop,
  stale error ignored, 153 stop, recovery after a song plays. **Not yet verified against real YouTube
  playback in this build environment** (YouTube is unreachable from CI), and Android playback still needs
  an emulator/device pass.

## 9. Security hardening (this release)

- Desktop UI server: binds only 127.0.0.1/::1, moves to the next port if one is taken (it never loads a
  page some other program serves), checks the `Host` header, serves only bundled files, GET/HEAD only,
  `nosniff`, same-origin resource policy. Navigation is limited to the app and YouTube's embed paths;
  other windows are refused or opened in the browser (YouTube links only).
- Desktop IPC: the page is a remote origin to Tauri, so each app command is declared in `build.rs` and
  allowed in `capabilities/default.json`; nothing else (YouTube's frames included) gets IPC.
  `ipc-permissions.test.mjs` keeps the UI, `generate_handler!`, `build.rs` and the capability in step.
  Before this fix every desktop build refused all core calls ("core_call not allowed"), which a run of the
  real app with the real core caught.
- Listening rooms: a guest can only ask the host for play, pause or seek (never queue changes), and the
  host can lock even those. Guests only load YouTube video IDs from the host (an ID naming a file on the
  guest's phone, or a malformed one that used to crash Android, is ignored), and positions are clamped.
- BTLink invites: only local-network addresses and a non-zero port are accepted; IPv6 invites work.
- Android: YouTube bridge uses an origin-locked message channel where WebView supports it, and validates
  every message; joining a room from a link asks first; tokens, keys and sync secrets are excluded from
  cloud backup and device transfer.
- Dependencies: `snow` 0.10 and current `serde_json`/`url`; `cargo audit` reports no vulnerabilities in
  the core or the desktop app (only "unmaintained" notices for transitive GTK/zbus crates).

## 10. Reference parity: Pear Desktop and ReVanced Extended (ideas only)

| Reference feature | BetterYTS Music |
|---|---|
| Discord presence, now-playing for OBS, captions, album colour theme, ambient mode, precise (wheel) volume, start page, skip disliked, SponsorBlock, Return YouTube Dislike, lyrics, tray/media keys/mini player, notifications, shortcuts | ✅ desktop |
| Start tab, skip disliked, captions default, SponsorBlock, RYD, share-link cleaning, background play, system share sheet | ✅ Android |
| Downloader, equalizer/compressor, visualizer, quality changer, crossfade, video/audio-only toggle | ⛔ need the media stream; YouTube's embed terms don't allow extracting it |
| Per-app output device (desktop) | 🔵 Planned; Android has a system output switcher |
| Android Auto | 🔵 Planned (needs a media-browser service; not shipped half-done) |
| Last.fm | 🔵 Planned |
