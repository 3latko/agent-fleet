import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import { tempHome, runHook, ROOT } from './helpers.mjs';
import { startBoard } from '../board/server.mjs';
import { createStore } from '../board/store.mjs';

const FIX = join(ROOT, 'test', 'fixtures', 'hook-inputs');
const fixtures = readdirSync(FIX).filter((f) => f.endsWith('.json')).sort();
const wrap = (payload) => ({ source: 'claude-code', event: payload.hook_event_name ?? null, payload });

async function withBoard(fn, opts = {}) {
  const home = tempHome();
  const board = await startBoard({ port: 0, home: home.dir, ...opts });
  try {
    await fn(board, home);
  } finally {
    await board.close();
    home.cleanup();
  }
}

const post = (board, body, headers = { 'content-type': 'application/json' }) =>
  fetch(`${board.url}/api/events`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

// Raw request so we can set an arbitrary Host header.
function rawGet(port, path, host) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test('every fixture posts, lands in the store and on disk, and reaches a subscriber', async () => {
  await withBoard(async (board, home) => {
    const got = [];
    const off = board.subscribe((e) => got.push(e));
    for (const f of fixtures) {
      const payload = JSON.parse(readFileSync(join(FIX, f), 'utf8'));
      const res = await post(board, wrap(payload));
      assert.equal(res.status, 202, f);
      assert.deepEqual(await res.json(), { ok: true }, f);
    }
    off();
    assert.equal(board.store.events().length, fixtures.length);
    assert.equal(got.length, fixtures.length);
    const lines = readFileSync(join(home.dir, 'events.ndjson'), 'utf8').trim().split('\n');
    assert.equal(lines.length, fixtures.length);
    assert.equal(JSON.parse(lines[0]).sessionId !== null, true);
    await post(board, wrap(JSON.parse(readFileSync(join(FIX, fixtures[0]), 'utf8'))));
    assert.equal(got.length, fixtures.length, 'unsubscribed fn is not called');
  });
});

test('health shows boot id, count and start time', async () => {
  await withBoard(async (board) => {
    await post(board, wrap(JSON.parse(readFileSync(join(FIX, 'SessionStart.json'), 'utf8'))));
    const h = await (await fetch(`${board.url}/api/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.bootId, board.bootId);
    assert.equal(h.events, 1);
    assert.ok(!Number.isNaN(Date.parse(h.startedAt)));
  });
});

test('restart on the same home replays events and changes the boot id', async () => {
  const home = tempHome();
  try {
    const a = await startBoard({ port: 0, home: home.dir });
    for (const f of fixtures) await post(a, wrap(JSON.parse(readFileSync(join(FIX, f), 'utf8'))));
    const count = a.store.events().length;
    await a.close();
    const b = await startBoard({ port: 0, home: home.dir });
    try {
      assert.equal(b.store.events().length, count);
      assert.notEqual(b.bootId, a.bootId);
      assert.equal((await (await fetch(`${b.url}/api/health`)).json()).events, count);
    } finally {
      await b.close();
    }
  } finally {
    home.cleanup();
  }
});

test('replay skips bad lines', async () => {
  const home = tempHome();
  try {
    const file = join(home.dir, 'events.ndjson');
    const s = createStore({ file });
    s.append({ type: 'stop', sessionId: 's1' });
    (await import('node:fs')).appendFileSync(file, 'not json\n{"type":"prompt","sessionId":"s2"}\n');
    const s2 = createStore({ file });
    assert.equal(s2.replay(), 2);
  } finally {
    home.cleanup();
  }
});

test('unknown events and events without a session are dropped', async () => {
  await withBoard(async (board) => {
    for (const body of [
      { source: 'claude-code', event: null, payload: { session_id: 's1' } },
      { source: 'claude-code', event: 'Bogus', payload: { session_id: 's1' } },
      { source: 'claude-code', event: 'Stop', payload: {} },
    ]) {
      const res = await post(board, body);
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { ok: true, dropped: true });
    }
    assert.equal(board.store.events().length, 0);
  });
});

test('bad JSON is 400 and the server keeps working', async () => {
  await withBoard(async (board) => {
    assert.equal((await post(board, '{nope')).status, 400);
    assert.equal((await post(board, '[1]')).status, 400);
    assert.equal((await fetch(`${board.url}/api/health`)).status, 200);
  });
});

test('wrong Host header is 403, localhost is fine', async () => {
  await withBoard(async (board) => {
    assert.equal(await rawGet(board.port, '/api/health', 'evil.example.com'), 403);
    assert.equal(await rawGet(board.port, '/api/health', `evil.example.com:${board.port}`), 403);
    assert.equal(await rawGet(board.port, '/api/health', `localhost:${board.port}`), 200);
    assert.equal(await rawGet(board.port, '/api/health', `127.0.0.1:${board.port}`), 200);
  });
});

test('non-JSON content type is 415', async () => {
  await withBoard(async (board) => {
    const res = await post(board, '{}', { 'content-type': 'text/plain' });
    assert.equal(res.status, 415);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  });
});

test('body over 4 MB is 413', async () => {
  await withBoard(async (board) => {
    const big = JSON.stringify({ source: 'claude-code', event: 'Stop', payload: { x: 'a'.repeat(4 * 1024 * 1024 + 10) } });
    const res = await post(board, big);
    assert.equal(res.status, 413);
    assert.equal((await fetch(`${board.url}/api/health`)).status, 200);
  });
});

test('rotation moves the file to events.1.ndjson and keeps only the new file in memory', async () => {
  const home = tempHome();
  try {
    const store = createStore({ file: join(home.dir, 'events.ndjson'), maxBytes: 300 });
    for (let i = 0; i < 12; i++) store.append({ type: 'stop', sessionId: `s${i}`, pad: 'x'.repeat(40) });
    assert.ok(existsSync(join(home.dir, 'events.1.ndjson')));
    assert.ok(statSync(join(home.dir, 'events.ndjson')).size <= 300);
    assert.ok(store.events().length < 12);
    assert.equal(store.events().at(-1).sessionId, 's11');
    const onDisk = readFileSync(join(home.dir, 'events.ndjson'), 'utf8').trim().split('\n').length;
    assert.equal(store.events().length, onDisk);
  } finally {
    home.cleanup();
  }
});

test('events file is mode 0600', async () => {
  await withBoard(async (board, home) => {
    await post(board, wrap(JSON.parse(readFileSync(join(FIX, 'SessionStart.json'), 'utf8'))));
    assert.equal(statSync(join(home.dir, 'events.ndjson')).mode & 0o777, 0o600);
  });
});

test('config endpoint hides secret-looking keys; unknown path is 404 JSON', async () => {
  await withBoard(
    async (board) => {
      const cfg = await (await fetch(`${board.url}/api/config`)).json();
      assert.equal(cfg.port, 1);
      assert.equal('apiToken' in cfg, false);
      assert.equal('password' in cfg.nested, false);
      assert.equal(cfg.nested.ok, true);
      const res = await fetch(`${board.url}/nope`);
      assert.equal(res.status, 404);
      assert.equal((await res.json()).ok, false);
    },
    { config: { port: 1, apiToken: 'x', nested: { password: 'y', ok: true } } },
  );
});

test('static files reject .. and anything outside the folder', async () => {
  await withBoard(async (board) => {
    for (const p of ['/..%2f..%2fpackage.json', '/%2e%2e/package.json', '/../package.json']) {
      const res = await rawGetStatus(board.port, p);
      assert.notEqual(res, 200, p);
    }
  });
});

function rawGetStatus(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test('end to end: the telemetry hook delivers an event', async () => {
  await withBoard(async (board) => {
    const payload = JSON.parse(readFileSync(join(FIX, 'UserPromptSubmit.json'), 'utf8'));
    const r = await runHook(join(ROOT, 'hooks', 'scripts', 'telemetry.mjs'), payload, { FLEET_URL: board.url });
    assert.equal(r.code, 0);
    assert.equal(board.store.events().length, 1);
    assert.equal(board.store.events()[0].type, 'prompt');
  });
});

test('fleet board cli exports summary and main', async () => {
  const mod = await import('../lib/cli/board.mjs');
  assert.equal(typeof mod.summary, 'string');
  assert.equal(typeof mod.main, 'function');
});
