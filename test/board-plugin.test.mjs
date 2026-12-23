import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { tempHome } from './helpers.mjs';
import { createPluginCheck, readInstalled, failureText, CHECK_MS, RETRY_MS, PLUGIN_ID } from '../board/plugin.mjs';
import { startBoard } from '../board/server.mjs';

process.env.FLEET_LIVE = 'off';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

// Stands in for `claude plugin ...`: logs its arguments and, in mode `ok`, moves the installed copy
// to the head the fake gh reports.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.CLAUDE_CONFIG_DIR;
const args = process.argv.slice(2);
const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch { return ''; } };
fs.appendFileSync(path.join(dir, 'claude.log'), JSON.stringify(args) + '\\n');
const mode = read('mode');
const finish = () => {
  if (mode === 'fail-marketplace' && args[1] === 'marketplace') {
    console.log('Updating marketplace: agent-fleet...\\u2718 Failed to update marketplace(s): https://someone:pw@example.test unreachable');
    process.exit(1);
  }
  if (args[1] === 'update' && mode !== 'kept') {
    const file = path.join(dir, 'plugins', 'installed_plugins.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.plugins['agent-fleet@agent-fleet'][0].gitCommitSha = read('head');
    fs.writeFileSync(file, JSON.stringify(data));
  }
};
if (mode === 'slow') {
  const wait = setInterval(() => { if (fs.existsSync(path.join(dir, 'release'))) { clearInterval(wait); finish(); } }, 20);
} else finish();
`;

const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.CLAUDE_CONFIG_DIR;
const query = process.argv[process.argv.length - 1];
if (!query.includes('defaultBranchRef')) { console.log('{"data":{}}'); process.exit(0); }
fs.appendFileSync(path.join(dir, 'gh.log'), query + '\\n');
if (fs.existsSync(path.join(dir, 'gh-down'))) { console.error('error connecting to api.github.com'); process.exit(1); }
const oid = fs.readFileSync(path.join(dir, 'head'), 'utf8').trim();
console.log(JSON.stringify({ data: { repository: { defaultBranchRef: { target: { oid } } } } }));
`;

function setup({ installed = OLD, head = NEW, scope = 'user', source = { source: 'github', repo: 'owner/repo' } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-plugin-'));
  const put = (name, text) => writeFileSync(join(dir, name), text);
  mkdirSync(join(dir, 'plugins'));
  if (installed) {
    put('plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: { [PLUGIN_ID]: [{ scope, gitCommitSha: installed }] } }));
  }
  put('plugins/known_marketplaces.json', JSON.stringify({ 'agent-fleet': { source } }));
  put('head', head);
  for (const [name, body] of [['claude', FAKE_CLAUDE], ['gh', FAKE_GH]]) {
    put(name, body);
    chmodSync(join(dir, name), 0o755);
  }
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir };
  delete env.FLEET_GITHUB;
  const lines = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n') : []);
  let time = 1e12;
  return {
    dir,
    env,
    put,
    claudeCalls: () => lines('claude.log').map((l) => JSON.parse(l)),
    ghCalls: () => lines('gh.log'),
    tick: (ms) => (time += ms),
    check: (more = {}) => createPluginCheck({ env, now: () => time, gh: join(dir, 'gh'), claude: () => join(dir, 'claude'), ...more }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function using(opts, fn) {
  const t = setup(opts);
  try {
    await fn(t);
  } finally {
    t.cleanup();
  }
}

const A = OLD.slice(0, 12);
const B = NEW.slice(0, 12);

test('current and outdated compare the installed commit with the head of the repo', async () => {
  await using({ installed: NEW }, async (t) => {
    assert.deepEqual(await t.check().status(), { state: 'current', installed: B, latest: B });
  });
  await using({}, async (t) => {
    assert.deepEqual(await t.check().status(), { state: 'outdated', installed: A, latest: B });
    assert.match(t.ghCalls()[0], /repository\(owner: "owner", name: "repo"\)/);
    assert.equal(t.claudeCalls().length, 0, 'looking runs no claude');
  });
});

test('nothing to compare: not installed, project-only, another source, a broken file', async () => {
  const cases = [
    [{ installed: null }, 'not_installed'],
    [{ scope: 'project' }, 'unknown'],
    [{ source: { source: 'directory', path: '/x' } }, 'unknown'],
    [{ source: { source: 'github', repo: 'owner/repo"){x' } }, 'unknown'],
    [{ source: { source: 'github', repo: 'owner/repo', ref: 'v1' } }, 'unknown'],
    [{ installed: 'not-a-sha' }, 'unknown'],
  ];
  for (const [opts, state] of cases) {
    await using(opts, async (t) => {
      const check = t.check();
      assert.equal((await check.status()).state, state, JSON.stringify(opts));
      assert.equal((await check.update()).refused, true);
      assert.equal(t.ghCalls().length + t.claudeCalls().length, 0);
    });
  }
  await using({}, async (t) => {
    t.put('plugins/installed_plugins.json', '{');
    assert.equal(readInstalled(t.dir).state, 'unknown');
  });
});

test('off by FLEET_GITHUB or the config: no call to GitHub and no update', async () => {
  await using({}, async (t) => {
    for (const check of [t.check({ env: { ...t.env, FLEET_GITHUB: 'off' } }), t.check({ config: { github: { enabled: false } } })]) {
      assert.equal((await check.status()).state, 'off');
      assert.equal((await check.update()).refused, true);
    }
    assert.equal(t.ghCalls().length + t.claudeCalls().length, 0);
  });
});

test('the check is cached, retried sooner after a failure, and repeated when the copy changes', async () => {
  await using({}, async (t) => {
    const check = t.check();
    await Promise.all([check.status(), check.status()]);
    t.tick(CHECK_MS - 1);
    await check.status();
    assert.equal(t.ghCalls().length, 1);
    t.tick(1);
    await check.status();
    assert.equal(t.ghCalls().length, 2);

    t.put('plugins/installed_plugins.json', JSON.stringify({ plugins: { [PLUGIN_ID]: [{ scope: 'user', gitCommitSha: NEW }] } }));
    assert.equal((await check.status()).state, 'current');
    assert.equal(t.ghCalls().length, 3);

    t.put('gh-down', '');
    t.tick(CHECK_MS);
    const failed = await check.status();
    assert.equal(failed.state, 'unknown');
    assert.match(failed.reason, /error connecting/);
    t.tick(RETRY_MS - 1);
    await check.status();
    assert.equal(t.ghCalls().length, 4);
    t.tick(1);
    await check.status();
    assert.equal(t.ghCalls().length, 5);
  });
  await using({}, async (t) => {
    const missing = await t.check({ gh: join(t.dir, 'no-gh') }).status();
    assert.match(missing.reason, /gh is not installed/);
  });
});

test('update refreshes the marketplace, then updates, with fixed arguments', async () => {
  await using({}, async (t) => {
    const check = t.check();
    assert.deepEqual(await check.update(), { ok: true });
    assert.deepEqual(t.claudeCalls(), [
      ['plugin', 'marketplace', 'update', 'agent-fleet'],
      ['plugin', 'update', 'agent-fleet@agent-fleet', '--scope', 'user'],
    ]);
    assert.deepEqual(await check.status(), { state: 'current', installed: B, latest: B, updated: true, restartBoard: false });
  });
});

test('a board running from the plugin cache asks to be restarted', async () => {
  await using({}, async (t) => {
    const boardDir = join(t.dir, 'plugins', 'cache', 'agent-fleet', 'board');
    mkdirSync(boardDir, { recursive: true });
    const check = t.check({ boardDir });
    await check.update();
    assert.equal((await check.status()).restartBoard, true);
  });
});

test('a failed refresh stops the update and shows a short error without the URL password', async () => {
  await using({}, async (t) => {
    t.put('mode', 'fail-marketplace');
    const check = t.check();
    const result = await check.update();
    assert.equal(result.ok, false);
    assert.match(result.error, /^✘ Failed to update marketplace/);
    assert.doesNotMatch(result.error, /pw@|someone/);
    assert.equal(t.claudeCalls().length, 1, 'plugin update is not run');
    const s = await check.status();
    assert.equal(s.state, 'outdated');
    assert.equal(s.error, result.error);
  });
});

test('claude saying all is well while the old copy stays is an error', async () => {
  await using({}, async (t) => {
    t.put('mode', 'kept');
    assert.deepEqual(await t.check().update(), { ok: false, error: 'Claude Code kept the old copy' });
  });
});

test('a missing claude is reported', async () => {
  await using({}, async (t) => {
    for (const claude of [() => null, () => join(t.dir, 'no-claude')]) {
      assert.deepEqual(await t.check({ claude }).update(), { ok: false, error: 'claude not found; set FLEET_CLAUDE' });
    }
  });
});

test('failureText picks the failing line, clips it and hides tokens', () => {
  assert.equal(failureText({ killed: true }, '', ''), 'claude timed out after 180 s');
  assert.equal(failureText({}, '', 'first\nlast ghp_0123456789abcdefghij'), 'last [REDACTED]');
  assert.equal(failureText({ message: 'Command failed' }, '', ''), 'Command failed');
  assert.equal(failureText({}, '✘ ' + 'x'.repeat(400), '').length, 200);
});

// ---- over HTTP ----

async function withBoard(t, fn) {
  const names = ['CLAUDE_CONFIG_DIR', 'FLEET_CLAUDE', 'FLEET_GH', 'FLEET_GITHUB'];
  const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: t.dir, FLEET_CLAUDE: join(t.dir, 'claude'), FLEET_GH: join(t.dir, 'gh') });
  delete process.env.FLEET_GITHUB;
  const home = tempHome();
  const board = await startBoard({ port: 0, home: home.dir });
  try {
    await fn(board);
  } finally {
    await board.close();
    home.cleanup();
    for (const [n, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  }
}

// node:http, so that Origin and Sec-Fetch-Site can be anything
function post(board, headers, body = '{}') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: board.port, path: '/api/plugin/update', method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const own = (board, more = {}) => ({ origin: board.url, 'content-type': 'application/json', ...more });
const getPlugin = async (board) => (await fetch(board.url + '/api/plugin')).json();

async function until(fn) {
  for (let i = 0; i < 250; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail('timed out');
}

test('POST /api/plugin/update only answers the board\'s own page', async () => {
  await using({}, async (t) => {
    await withBoard(t, async (board) => {
      const refused = [
        [{ 'content-type': 'application/json' }, 403],
        [own(board, { origin: 'http://evil.test' }), 403],
        [own(board, { origin: 'null' }), 403],
        [own(board, { origin: 'http://127.0.0.1:1' }), 403],
        [own(board, { 'sec-fetch-site': 'cross-site' }), 403],
        [own(board, { 'sec-fetch-site': 'same-site' }), 403],
        [own(board, { host: 'evil.test' }), 403],
        [own(board, { 'content-type': 'text/plain' }), 415],
      ];
      for (const [headers, status] of refused) assert.equal((await post(board, headers)).status, status, JSON.stringify(headers));
      assert.equal((await fetch(board.url + '/api/plugin/update')).status, 404);
      assert.equal(t.claudeCalls().length, 0);
    });
  });
});

test('over HTTP: one update at a time, nothing from the body reaches claude, the reply has no paths', async () => {
  await using({}, async (t) => {
    t.put('mode', 'slow');
    await withBoard(t, async (board) => {
      assert.equal((await getPlugin(board)).state, 'outdated');
      const first = post(board, own(board, { 'sec-fetch-site': 'same-origin' }), JSON.stringify({ plugin: 'x@y', cmd: 'rm', path: '/' }));
      await until(() => t.claudeCalls().length === 1);
      assert.equal((await getPlugin(board)).state, 'updating');
      const second = await post(board, own(board));
      assert.equal(second.status, 409);
      t.put('release', '');
      const done = await first;
      assert.equal(done.status, 200);
      assert.deepEqual(done.body, { ok: true, plugin: { state: 'current', installed: B, latest: B, updated: true, restartBoard: false } });
      assert.equal(t.claudeCalls().length, 2);
      assert.doesNotMatch(JSON.stringify(t.claudeCalls()), /x@y|rm/);
    });
  });
});

test('over HTTP: a failed update answers 502 with the short error', async () => {
  await using({}, async (t) => {
    t.put('mode', 'kept');
    await withBoard(t, async (board) => {
      const res = await post(board, own(board));
      assert.equal(res.status, 502);
      assert.equal(res.body.error, 'Claude Code kept the old copy');
      assert.equal(res.body.plugin.state, 'outdated');
    });
  });
});
