import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempHome, ROOT } from './helpers.mjs';
import { startBoard } from '../board/server.mjs';
import { timeRange, barOf, agentName, runName } from '../board/public/work.js';
import { pluginView } from '../board/public/plugin.js';
import { listAgents } from '../lib/agents.mjs';

const PUB = join(ROOT, 'board', 'public');

async function withBoard(fn) {
  const prev = process.env.FLEET_LIVE;
  process.env.FLEET_LIVE = 'off';
  process.env.FLEET_GITHUB ??= 'off';
  const home = tempHome();
  const board = await startBoard({ port: 0, home: home.dir });
  try {
    await fn(board);
  } finally {
    await board.close();
    home.cleanup();
    if (prev === undefined) delete process.env.FLEET_LIVE;
    else process.env.FLEET_LIVE = prev;
  }
}

test('serves index.html with the CSP, app.js and style.css', async () => {
  await withBoard(async (board) => {
    const res = await fetch(board.url + '/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'/);
    const js = await fetch(board.url + '/app.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    const css = await fetch(board.url + '/style.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
  });
});

test('path traversal is not served', async () => {
  await withBoard(async (board) => {
    for (const p of ['/../package.json', '/%2e%2e/package.json']) {
      const res = await fetch(board.url + p);
      assert.notEqual(res.status, 200, p);
    }
  });
});

test('app.js is valid syntax', () => {
  const r = spawnSync(process.execPath, ['--check', join(PUB, 'app.js')]);
  assert.equal(r.status, 0, String(r.stderr));
});

test('index.html has no inline script bodies and no style attributes', () => {
  const html = readFileSync(join(PUB, 'index.html'), 'utf8');
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.equal(m[2].trim(), '', 'inline script body');
    assert.match(m[1], /\bsrc=/);
  }
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
});

test('app.js, work.js and plugin.js never write HTML strings into the DOM', () => {
  for (const f of ['app.js', 'work.js', 'plugin.js']) {
    const js = readFileSync(join(PUB, f), 'utf8');
    assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, f);
    assert.doesNotMatch(js, /https?:\/\/(?!github\.com\/)/, f);
  }
});

test('the plugin line has a button only when the copy is behind', () => {
  const states = ['current', 'not_installed', 'off', 'unknown'];
  for (const state of states) assert.equal(pluginView({ state, reason: 'r' }).button, undefined, state);
  assert.equal(pluginView({ state: 'current' }).text, 'plugin up to date');
  assert.equal(pluginView({ state: 'unknown', reason: 'gh is not installed' }).text, 'plugin not checked: gh is not installed');
  assert.equal(pluginView({ state: 'outdated' }).button, 'Update plugin');
  assert.deepEqual(
    [pluginView({ state: 'outdated', error: 'no network' })].map((v) => [v.button, v.error]),
    [['Retry update', 'Update failed: no network']],
  );
  assert.equal(pluginView({ state: 'updating' }).busy, true);
  assert.match(pluginView({ state: 'current', updated: true }).text, /Start a new chat; running chats keep the old copy\.$/);
  assert.match(pluginView({ state: 'current', updated: true, restartBoard: true }).text, /Restart the board\.$/);
  assert.deepEqual(pluginView(null), {});
});

const MIN = 60 * 1000;

test('timeRange starts at the oldest open session, between 15 minutes and 12 hours back', () => {
  const now = 1e12;
  const of = (...sessions) => timeRange([{ sessions }], now).start;
  const s = (min, status) => ({ startedAt: now - min * MIN, status });
  assert.equal(of(s(40, 'running'), s(300, 'done')), now - 40 * MIN);
  assert.equal(of(s(90, 'done'), s(60, 'done')), now - 90 * MIN);
  assert.equal(of(s(2, 'running')), now - 15 * MIN);
  assert.equal(of(s(5000, 'stale')), now - 12 * 60 * MIN);
  assert.equal(of(), now - 15 * MIN);
});

test('barOf: solid while running, hatched rest while quiet, nothing outside the range', () => {
  const now = 1e12;
  const range = { start: now - 100 * MIN, end: now };
  const at = (m) => now - m * MIN;
  assert.deepEqual(barOf({ status: 'running', startedAt: at(50), lastTs: at(10) }, range, now), { left: 50, width: 50, quiet: 0 });
  assert.deepEqual(barOf({ status: 'waiting', startedAt: at(50), lastTs: at(10) }, range, now), { left: 50, width: 40, quiet: 10 });
  assert.deepEqual(barOf({ status: 'done', startedAt: at(200), stoppedAt: at(75) }, range, now), { left: 0, width: 25, quiet: 0 });
  assert.equal(barOf({ status: 'done', startedAt: at(300), endedAt: at(200) }, range, now), null);
  assert.equal(barOf({ status: 'running', startedAt: null }, range, now), null);
});

test('names drop the plugin prefix and the run stamp', () => {
  assert.equal(agentName('agent-fleet:builder'), 'builder');
  assert.equal(agentName(null), 'agent');
  assert.equal(runName('20261222-1611-guard-probe'), 'guard-probe');
});

test('GET /api/agents lists every agent file with model, effort and purpose', async () => {
  await withBoard(async (board) => {
    const { agents } = await (await fetch(board.url + '/api/agents')).json();
    assert.deepEqual(agents.map((a) => [a.name, a.model, a.effort]), [
      ['builder', 'sonnet', 'medium'], ['reviewer', 'sonnet', 'medium'], ['scout', 'haiku', 'low'],
    ]);
    assert.deepEqual(agents.map((a) => a.modelNote), [null, 'opus for large or risky changes', null]);
    for (const a of agents) assert.ok(a.description.length > 20, a.name);
  });
  assert.deepEqual(listAgents(join(ROOT, 'no-such-folder')), []);
});
