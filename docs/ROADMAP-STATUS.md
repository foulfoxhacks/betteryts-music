# BetterYTS Music: roadmap status

Where the Android app stands against the product outline (Music module). Audited 2026-12-01 by
reading the code on `main`; "exists" means the code is there and wired to the UI. Items marked
*device-checked* were also tried on a phone or emulator; the rest are checked in code only.

Paths are relative to `android/app/src/main/java/dev/foulfoxhacks/betteryts/music/` (Kotlin) and
`core/src/` (Rust) unless written in full.

## Already in place (keep working)

Rust core behind one JNI call (`bridge.rs`), playback through YouTube's IFrame player
(`player/PlayerController.kt`, `player/PlayerHtml.kt`), search, artist and playlist pages, user
playlists, favourites, history, followed artists, moods, queue, resume per song, Spotify and
Google/YouTube import, backup/restore (`backup.rs`), Listen Together (`together/RoomClient.kt`) and
BTLink (`link/`), VRChat sends (`inworld.rs`), plugins (`plugins.rs`), hidden artists/words, the
sideload updater (`update/Updater.kt`).

## 3.1 Home dashboard

- **Exists:** customizable, reorderable sections (`ui/HomeScreen.kt`, order and visibility from
  Settings › Customize › Home, `ui/CustomizeScreen.kt`): speed dial, quick picks, your mixes
  (radio from your listening), listen again (recently played), new releases from followed
  artists, "mixed for you" shelves (recommendations), your playlists, favourites, stations,
  smart playlists. Mood chips at the top.
- **Partial:** "continue listening" is covered by the restored queue (cued at the saved spot)
  rather than a Home card; trending is only a search shelf source.
- **Missing:** a stats summary card on Home; a "daily mix" separate from "your mixes".

## 3.2 Discovery

- **Exists:** mood chips (search queries), Explore (`ui/ExploreScreen.kt`), stations from a
  song/artist/playlist with tuning and feedback (`stations.rs`), genre keywords and
  tempo/key/energy re-ranking for songs on the phone (`recommend.rs`, `analysis.rs`).
- **Missing:** era and custom mood-combination filters; tempo/energy only for analysed device
  songs (YouTube audio is never extracted, by design).

## 3.3 Search

- **Exists:** suggestions (`suggest`), recent searches with remove/clear (`library.rs`
  `add_search`, `ui/PowerScreens.kt` `RecentSearches`), filters songs/playlists/artists
  (`api.rs` `Filter`), hidden artists/words.
- **Missing:** result sorting; local typo tolerance (relies on YouTube's own).

## 3.4 Player

- **Exists:** repeat all/one, shuffle (`queue.rs`), speed 0.5–2×, volume curve, EQ/compressor
  (`player/AudioFx.kt`, `ui/SoundPanel.kt`), full and mini player, PiP, album-art accent
  (`ui/theme/AlbumColor.kt`), gestures (`ui/PlayerGestures.kt`), lock screen / notification via
  the media session in the sideload build (`player/PlaybackService.kt`, `PlaybackHub.kt`),
  resume per song, autoplay stations when the queue ends (`AppViewModel.topUpRadio`), sleep
  timer, Song/Video switch (*device-checked* in PR #13).
- **Missing:** fade in/out between songs (true crossfade is impossible with one embedded player;
  a volume fade is possible).

## 3.5 Queue

- **Exists:** play next, add, remove, reorder, shuffle that keeps history (`queue.rs`, tested),
  save queue as playlist, persistence across restarts (`AppViewModel.saveQueue/restoreQueue`).
- **Done since the audit:** Previous queues (last 10 replaced or cleared queues, from Up next or
  Library › History) and Remove repeats (#15).

## 3.6 Lyrics

- **Exists:** LRCLIB lyrics with synced highlighting and auto-scroll, tap a line to seek,
  per-song timing offset, attribution line (`ui/PlayerScreens.kt` ~400–500).
- **Done since the audit:** lyrics text size (A− / A+, 0.8×–1.6×) and find in lyrics, which marks
  matching lines, steps through them and pauses following the song; both stay pinned above the list (`ui/PlayerScreens.kt` `LyricsTools`).
- **Missing:** full-screen lyrics, karaoke (word-level) style, translations (LRCLIB has none).

## 3.7 Library

- **Exists:** tabs All / Songs / Playlists / Artists / On this phone / History / Insights with a
  filter box (`ui/LibraryScreen.kt`); playlist bulk edit: multi-remove, add many, dedupe, merge,
  duplicate, reorder (`library.rs`); pins; dislikes.
- **Done since the audit:** Songs sort by date liked, title, artist, most played or last played
  (play counts come from the core, `smart.rs` `sort_tracks`).
- **Missing:** playlist descriptions, folders, custom
  artwork and sharing; a library-wide duplicates view; albums as a library item.

## 3.8 Smart playlists

- **Exists:** rule engine with preview and saved user rules (`smart.rs`, tested): Most played,
  Recently liked, On repeat, Never played, Forgotten favourites, Quick ones, Long mixes
  (`ui/PowerScreens.kt` editor).
- **Partial:** "Forgotten Gems" ≈ Forgotten favourites; "Replay" ≈ On repeat.
- **Missing:** Daily Favorites, Recently Discovered, Never Finished.

## 3.9 Artist / album explorer

- **Exists:** artist pages with paging, follow, artist radio (`ui/DetailScreens.kt`,
  `api.rs` `artist`); YouTube playlists/albums as collection pages.
- **Missing:** dedicated album pages with track numbers; "similar artists" on the artist page.

## 3.10 Statistics

- **Exists:** Library › Insights (`smart.rs` `insights`, `ui/PowerScreens.kt` `InsightsBody`):
  total minutes, plays, distinct artists, current/longest streak, plays by hour of day, listener
  type, top 5 artists and songs, clear stats. Local only, not in backups.
- **Done since the audit:** minutes today / 7 / 30 / 365 days, a 30-day chart, skips (Next in a
  song's first 30 seconds) with the most skipped songs, this calendar year's summary, and a
  "Record listening stats" switch (`library.rs` `DayStat`, `record_skip`, `stats_off`;
  `smart.rs` `insights`). Day-by-day time starts counting from this version.

## 3.11 Import

- **Exists:** Spotify (account and link), Google/YouTube account import with re-import in place
  (`spotify.rs`, `google.rs`, `library.rs` `import_youtube`), BetterYTS backup JSON with preview.
- **Missing:** M3U and CSV import; a failed-match report for Spotify matches.

## UI and Android

- **Exists:** themes including AMOLED (`ui/theme/Theme.kt`), custom themes, accent from album
  art; media session + notification + lock screen in the sideload build; app shortcuts
  (`res/xml/shortcuts.xml`).
- **Missing:** visualizers, home-screen widgets, Android Auto, Wear OS; accessibility is thin
  (few `contentDescription`s on icons and images).

## Work log

Each feature lands as its own PR; this list is updated with every merge.

| Feature | Outline | PR | Status |
|---|---|---|---|
| Queue history: restore a previous queue, remove duplicates | 3.5 | [#15](https://github.com/foulfoxhacks/betteryts-music/pull/15) | done |
| Library sorting: title, artist, most played, last played | 3.7 | [#16](https://github.com/foulfoxhacks/betteryts-music/pull/16) | done |
| Statistics: time by period, skips, yearly summary, off switch | 3.10 | [#17](https://github.com/foulfoxhacks/betteryts-music/pull/17) | done |
| Stats switch: ordered toggles, plays counted by when they happen | 3.10 | [#18](https://github.com/foulfoxhacks/betteryts-music/pull/18) | done |
| Base audit: desktop layouts that conflicted, artist "Load more" crash | - | [#36](https://github.com/foulfoxhacks/betteryts-music/pull/36) | done |
| Base audit: Android fixes from a device pass | - | [#37](https://github.com/foulfoxhacks/betteryts-music/pull/37) | done |
| Base audit: remaining Android screens and tablet layout | - | [#38](https://github.com/foulfoxhacks/betteryts-music/pull/38) | in review |
| Lyrics: text size, find in lyrics | 3.6 | [#39](https://github.com/foulfoxhacks/betteryts-music/pull/39) | in review |
