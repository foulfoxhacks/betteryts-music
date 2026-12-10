// Run with: node --test desktop/ui/player-errors.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const PE = createRequire(import.meta.url)('./player-errors.js');

test('classifies YouTube error codes', () => {
  for (const c of [2, 100, 101, 150, 152]) assert.equal(PE.classify(c), 'song', `code ${c}`);
  for (const c of [153, PE.INIT_FAILED]) assert.equal(PE.classify(c), 'player', `code ${c}`);
  for (const c of [5, 0, 999]) assert.equal(PE.classify(c), 'temporary', `code ${c}`);
});

test('player-wide errors stop instead of skipping through the queue', () => {
  assert.equal(PE.decide({ code: 153 }).action, 'stop');
  assert.equal(PE.decide({ code: PE.INIT_FAILED, consecutive: 0 }).action, 'stop');
});

test('temporary errors retry a bounded number of times, then skip', () => {
  assert.equal(PE.decide({ code: 5, attempt: 0 }).action, 'retry');
  assert.equal(PE.decide({ code: 5, attempt: PE.MAX_RETRIES }).action, 'skip');
});

test('songs that can never play are skipped without retrying', () => {
  for (const c of [2, 100, 101, 150, 152]) assert.equal(PE.decide({ code: c }).action, 'skip', `code ${c}`);
});

test('skipping stops after too many failures in a row', () => {
  assert.equal(PE.decide({ code: 150, consecutive: PE.MAX_CONSECUTIVE - 2 }).action, 'skip');
  assert.equal(PE.decide({ code: 150, consecutive: PE.MAX_CONSECUTIVE - 1 }).action, 'stop');
});

test('skipping stops when every song in the queue failed', () => {
  const d = PE.decide({ code: 100, allFailed: true });
  assert.equal(d.action, 'stop');
  assert.match(d.text, /any song/);
});

test('room members never skip or retry for the room', () => {
  for (const c of [5, 100, 153]) assert.equal(PE.decide({ code: c, member: true }).action, 'none');
});

test('every decision has a message', () => {
  for (const c of [2, 5, 100, 101, 150, 152, 153, PE.INIT_FAILED, 42]) {
    for (const attempt of [0, 1]) assert.ok(PE.decide({ code: c, attempt }).text.length > 10);
  }
});
