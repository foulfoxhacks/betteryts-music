# BetterYTS Music — Privacy

**In short:** no account, no ads, no analytics, no tracking. Your library lives on your device.
The same statement is shown in the app under Settings › About › Privacy.

## Stays on your device
Liked songs, playlists, history, followed artists, stations, smart playlists, search history,
listening statistics and settings. Listening history stays local unless you explicitly enable the
separate History sharing setting on each device. Local-file plays, listening statistics and search
history remain local. Backups are files you save yourself; the app never uploads one.
Listening statistics and search history are never included in backups.

## Sent to services, and why
| Where | What | When |
|---|---|---|
| BetterYTS API (yts.foulfoxhacks.dev) | Search text, song/playlist/artist IDs; skip-segment and dislike look-ups | Searching and browsing |
| YouTube (youtube-nocookie.com embedded player) | Whatever YouTube's official player sends | Playing a song |
| YouTube Music (music.youtube.com) | The song a radio/station grows from | Radio and stations |
| LRCLIB (lrclib.net) | Song title and artist | Lyrics plugin on |
| Google / Spotify | OAuth sign-in; read-only import | Only if you connect them; tokens stay on the device |
| BetterYTS Sync (`/api/sync/…`) | Encrypted library data in its own vault. Optional listening history uses a separate vault ID, auth secret and AES-256-GCM key derived with a different namespace; the server sees ciphertext only | Library Sync after you create or enter a code; history only after you separately opt in on each device |
| BetterYTS rooms | Room playback messages | Listen Together |
| BetterYTS VRChat handoff | Only the playlists you pick: song IDs, titles, channel names | Send to a VRChat world |
| Scrobbling service you connect | Song, artist, time played | Only if you connect one |
| Update manifest (yts.foulfoxhacks.dev) | A version check | Sideload build, every few hours |

Every service sees your IP address, as with any website.

**Sync**: the library is encrypted on your device with a key derived from your sync code, which
never leaves your devices. BetterYTS stores ciphertext and can't read it. Library Sync covers liked
songs, playlists, followed artists, dislikes, smart playlists and hidden lists — not the queue,
listening statistics or search history. Optional listening-history sharing is a separate encrypted
vault, off by default on every device, and shares up to 300 recent YouTube plays (never local files).
Turning it off stops future uploads but does not delete an existing server copy; use the explicit
erase control to delete that copy. Each device must opt in separately.

## Diagnostics
Settings › Diagnostics is local. A copied report leaves out song IDs, searches, tokens and room
codes, and is only shared if you paste it somewhere.

## Permissions
Internet; notifications (playback controls); music files (only for "On this phone", when you allow
it); install packages (sideload updater only). No location, contacts, microphone or camera.

## Deleting your data
Clear the app's storage in Android settings, or uninstall. Disconnect Google in Library to revoke
its token. Settings › Sync › Erase the synced copy deletes the encrypted copy on BetterYTS; every
device keeps its own library.
