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
- ✅ Captions selector — Android, website. ⛔ desktop panel (the embed hides caption tracks behind its own menu; use the player's CC button).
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
| Discord Rich Presence | 🔵 | 🔵 | — |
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
| Audio device selection | 🔵 | Settings › Audio |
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

1. **Discord Rich Presence** (desktop) — Pear Desktop's most-used plugin; a small IPC client in `main.rs`.
2. **Album pages** once the BetterYTS API exposes them.
3. **Desktop local files** using the core's existing `analysis.file` (symphonia) for BPM/key.
4. **Internet rooms from desktop** (the website's room protocol already exists).
5. **Sidebar reordering** and **new-release notifications** for followed artists (feed diff on a timer).
6. **Last.fm** scrobbling alongside ListenBrainz.
