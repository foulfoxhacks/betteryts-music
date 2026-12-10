// The page is a remote origin to Tauri, so every command it calls must be registered in main.rs,
// declared in build.rs and allowed in capabilities/default.json. If one is missing, the call fails
// with "not allowed" and the app can't reach its core. Run: node --test desktop/ui/ipc-permissions.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const sorted = (xs) => [...new Set(xs)].sort();

const invoked = sorted([...read('./app.js').matchAll(/invoke\('([a-z_]+)'/g)].map((m) => m[1]));
const handler = read('../src-tauri/src/main.rs').match(/generate_handler!\[([^\]]*)\]/);
const registered = sorted(handler[1].split(',').map((s) => s.trim()).filter(Boolean));
const declared = sorted([...read('../src-tauri/build.rs').match(/COMMANDS: &\[&str\] = &\[([^\]]*)\]/)[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]));
const capability = JSON.parse(read('../src-tauri/capabilities/default.json'));
const allowed = sorted(capability.permissions.filter((p) => p.startsWith('allow-')).map((p) => p.slice(6).replace(/-/g, '_')));

test('every command the page calls is registered', () => {
  for (const c of invoked) assert.ok(registered.includes(c), `${c} is not in generate_handler!`);
});
test('registered commands are declared in build.rs', () => assert.deepEqual(declared, registered));
test('declared commands are allowed for the page', () => assert.deepEqual(allowed, declared));
test('only the app page gets IPC', () => {
  assert.deepEqual(capability.windows, ['main']);
  assert.deepEqual(capability.remote.urls, ['http://localhost:*']);
});
