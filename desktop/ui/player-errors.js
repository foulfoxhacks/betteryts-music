// What to do when YouTube's IFrame player reports an error. Kept apart from app.js, with no DOM
// access, so tests can run it in Node (desktop/ui/player-errors.test.mjs).
//
// YouTube's codes (https://developers.google.com/youtube/iframe_api_reference#onError):
//   2    bad video ID                          → this song can never play here
//   5    HTML5 player error                    → often temporary: retry once
//   100  removed or private                    → this song can never play here
//   101, 150  uploader blocks embedding        → this song can never play here
//   152  embedding refused                     → this song can never play here
//   153  player couldn't identify the app      → affects every song: stop, don't skip
// INIT_FAILED is ours: the player didn't start in time (no network, YouTube blocked).
'use strict';
(function (root) {
  const INIT_FAILED = 9002;
  const MAX_RETRIES = 1; // per song, for temporary errors
  const MAX_CONSECUTIVE = 3; // songs in a row that fail before auto-skip stops
  const INIT_TIMEOUT_MS = 15000;
  const INIT_ATTEMPTS = 2; // automatic player starts before asking the user

  const TEXT = {
    2: "That song's link isn't valid.",
    5: "The player couldn't play that song.",
    100: 'That song was removed or made private.',
    101: "The uploader doesn't allow this song in other apps.",
    150: "The uploader doesn't allow this song in other apps.",
    152: 'YouTube refused to play this song here.',
    153: "YouTube couldn't verify this app's player. Restart the app; if it keeps happening, update it.",
    [INIT_FAILED]: "Couldn't start YouTube's player. Check your connection, then press Play to try again.",
  };

  /** 'song' (this video can't play), 'player' (nothing will play), or 'temporary'. */
  function classify(code) {
    if (code === 153 || code === INIT_FAILED) return 'player';
    if (code === 2 || code === 100 || code === 101 || code === 150 || code === 152) return 'song';
    return 'temporary';
  }

  function describe(code) {
    return TEXT[code] || `Couldn't play that song (error ${code}).`;
  }

  /**
   * Decides the response to one error.
   *   attempt      retries already made for this song
   *   consecutive  songs in a row that failed before this one
   *   allFailed    every song in the queue has now failed
   *   member       we follow someone else's room and don't control the queue
   * Returns { action: 'none' | 'retry' | 'skip' | 'stop', text }.
   */
  function decide({ code, attempt = 0, consecutive = 0, allFailed = false, member = false }) {
    const kind = classify(code);
    if (member) return { action: 'none', text: `This song can't play here (error ${code}). The room keeps going.` };
    if (kind === 'player') return { action: 'stop', text: describe(code) };
    if (kind === 'temporary' && attempt < MAX_RETRIES) return { action: 'retry', text: `${describe(code)} Trying again…` };
    if (allFailed) return { action: 'stop', text: "Couldn't play any song in this queue." };
    if (consecutive + 1 >= MAX_CONSECUTIVE) {
      return { action: 'stop', text: `${consecutive + 1} songs in a row couldn't play, so skipping stopped. Check your connection, then press Play or Next.` };
    }
    return { action: 'skip', text: `${describe(code)} Skipping.` };
  }

  const api = { INIT_FAILED, MAX_RETRIES, MAX_CONSECUTIVE, INIT_TIMEOUT_MS, INIT_ATTEMPTS, classify, describe, decide };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PlayerErrors = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
