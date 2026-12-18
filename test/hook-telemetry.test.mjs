import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, runHook } from './helpers.mjs';
import { buildBody } from '../hooks/scripts/telemetry.mjs';

const SCRIPT = join(ROOT, 'hooks', 'scripts', 'telemetry.mjs');
const INPUT = { session_id: 's1', hook_event_name: 'Stop', cwd: '/tmp/x', last_assistant_message: 'hi' };
const CLEAN = {
  FLEET_URL: '',
  FLEET_CHILD: '',
  CLAUDE_CODE_SESSION_ID: '',
  CLAUDE_CODE_HOST_SESSION_ID: '',
};

let server;
let url;
let requests = [];
let mode = 'ok';
const sockets = new Set();

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (mode === 'hang') return;
      res.statusCode = mode === 'error' ? 500 : 200;
      res.end('{}');
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((r) => server.close(r));
});

const silent = (r) => {
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
};

test('buildBody: shape, parent and host sessions', () => {
  assert.deepEqual(buildBody(INPUT, {}), { source: 'claude-code', event: 'Stop', payload: INPUT });
  const b = buildBody(INPUT, { CLAUDE_CODE_SESSION_ID: 'p1', CLAUDE_CODE_HOST_SESSION_ID: 'local_abc' });
  assert.equal(b.payload.parent_session, 'p1');
  assert.equal(b.payload.host_session, 'local_abc');
  const same = buildBody(INPUT, { CLAUDE_CODE_SESSION_ID: 's1' });
  assert.ok(!('parent_session' in same.payload));
  assert.ok(!('host_session' in same.payload));
  assert.equal(buildBody({ session_id: 's' }, {}, 'Notification').event, 'Notification');
});

test('posts the body to /api/events (trailing slash stripped)', async () => {
  requests = [];
  mode = 'ok';
  const r = await runHook(SCRIPT, INPUT, {
    ...CLEAN,
    FLEET_URL: `${url}/`,
    CLAUDE_CODE_SESSION_ID: 'parent-1',
    CLAUDE_CODE_HOST_SESSION_ID: 'local_abc',
  });
  silent(r);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, '/api/events');
  assert.match(requests[0].headers['content-type'], /application\/json/);
  assert.deepEqual(JSON.parse(requests[0].body), {
    source: 'claude-code',
    event: 'Stop',
    payload: { ...INPUT, parent_session: 'parent-1', host_session: 'local_abc' },
  });
});

test('no parent_session when equal or absent, no host_session when absent', async () => {
  for (const sid of ['s1', '']) {
    requests = [];
    const r = await runHook(SCRIPT, INPUT, { ...CLEAN, FLEET_URL: url, CLAUDE_CODE_SESSION_ID: sid });
    silent(r);
    const { payload } = JSON.parse(requests[0].body);
    assert.ok(!('parent_session' in payload));
    assert.ok(!('host_session' in payload));
  }
});

test('no FLEET_URL: no request, exit 0', async () => {
  requests = [];
  silent(await runHook(SCRIPT, INPUT, CLEAN));
  assert.equal(requests.length, 0);
});

test('FLEET_CHILD=1: no request', async () => {
  requests = [];
  silent(await runHook(SCRIPT, INPUT, { ...CLEAN, FLEET_URL: url, FLEET_CHILD: '1' }));
  assert.equal(requests.length, 0);
});

test('non-2xx response: exit 0, silent', async () => {
  mode = 'error';
  requests = [];
  silent(await runHook(SCRIPT, INPUT, { ...CLEAN, FLEET_URL: url }));
  assert.equal(requests.length, 1);
  mode = 'ok';
});

test('dead server: exit 0 within 2 s', async () => {
  const dead = http.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadUrl = `http://127.0.0.1:${dead.address().port}`;
  await new Promise((r) => dead.close(r));
  const t = Date.now();
  silent(await runHook(SCRIPT, INPUT, { ...CLEAN, FLEET_URL: deadUrl }));
  assert.ok(Date.now() - t < 2000);
});

test('server that never answers: exit 0 within 2 s', async () => {
  mode = 'hang';
  requests = [];
  const t = Date.now();
  silent(await runHook(SCRIPT, INPUT, { ...CLEAN, FLEET_URL: url }));
  assert.ok(Date.now() - t < 2000);
  assert.equal(requests.length, 1);
  mode = 'ok';
});

test('bad stdin: exit 0, no request, silent', async () => {
  requests = [];
  const { spawn } = await import('node:child_process');
  for (const text of ['not json', '', '[1,2]']) {
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [SCRIPT], {
        env: { ...process.env, ...CLEAN, FLEET_URL: url },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (err += d));
      c.on('close', (code) => resolve({ code, stdout: out, stderr: err }));
      c.stdin.end(text);
    });
    silent(r);
  }
  assert.equal(requests.length, 0);
});

test('works through a symlink to the script', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-link-'));
  try {
    const link = join(dir, 'telemetry.mjs');
    symlinkSync(SCRIPT, link);
    requests = [];
    silent(await runHook(link, INPUT, { ...CLEAN, FLEET_URL: url }));
    assert.equal(requests.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
