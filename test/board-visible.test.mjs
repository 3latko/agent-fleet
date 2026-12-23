import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempHome } from './helpers.mjs';
process.env.FLEET_LIVE = 'off';
process.env.FLEET_GITHUB = 'off';
import { startBoard } from '../board/server.mjs';
import { visibleState, hideAfterMs } from '../board/state/visible.mjs';
import { shownGroups, hiddenRecent } from '../board/public/work.js';

const now = Date.parse('2026-12-23T12:00:00Z');
const ago = (min) => now - min * 60 * 1000;
const agent = (id, status, min) => ({ id, status, lastTs: ago(min) });
const session = (id, status, min, agents = []) => ({ id, status, lastTs: ago(min), agents });
const full = (...groups) => ({
  groups: groups.map((sessions, i) => ({ cwd: `/w/${i}`, sessions })),
  counts: { costTodayUsd: 1.5 },
  links: { runs: {}, sessions: {} },
});
const ids = (v) => shownGroups(v.groups, { now }).flatMap((g) => g.sessions.flatMap((s) => [s.id, ...s.agents.map((a) => a.id)]));

test('rows quiet for over 30 minutes are left out by default, with their counts', () => {
  const value = full([session('new', 'idle', 30, [agent('a-new', 'done', 5), agent('a-old', 'done', 31)])], [session('old', 'done', 31)]);
  const v = visibleState(value, now, {});
  assert.deepEqual(ids(v), ['new', 'a-new']);
  assert.deepEqual([v.counts.sessions, v.counts.idle, v.counts.done, v.counts.agents, v.counts.hiddenSessions], [1, 1, 0, 1, 1]);
  assert.equal(v.counts.costTodayUsd, 1.5, 'hidden work still counts in the cost');
  assert.equal(value.groups[0].sessions[0].agents.length, 2, 'the full tree is not changed');
});

test('running and waiting rows stay, and keep their session', () => {
  const value = full([session('w', 'waiting', 90), session('r', 'running', 90), session('i', 'idle', 90, [agent('a-r', 'running', 90), agent('a-s', 'stale', 90)])]);
  assert.deepEqual(ids(visibleState(value, now, {})), ['w', 'r', 'i', 'a-r']);
});

test('hideAfterMinutes: custom, 0 never hides, bad values fall back to 30', () => {
  const value = full([session('s', 'idle', 10)]);
  assert.deepEqual(ids(visibleState(value, now, { hideAfterMinutes: 5 })), []);
  assert.deepEqual(ids(visibleState(value, now, { hideAfterMinutes: 60 })), ['s']);
  assert.equal(visibleState(full([session('s', 'done', 9999)]), now, { hideAfterMinutes: 0 }).groups.length, 1);
  for (const bad of [-1, '5', null, NaN]) assert.equal(hideAfterMs({ hideAfterMinutes: bad }), 30 * 60 * 1000);
});

test('/api/state leaves a session out once it has aged past the limit', async () => {
  const home = tempHome();
  let time = Date.now();
  const board = await startBoard({ port: 0, home: home.dir, now: () => time, config: { hideAfterMinutes: 1 } });
  try {
    const payload = { hook_event_name: 'SessionStart', session_id: 'sess-aged', cwd: '/w/x' };
    await fetch(`${board.url}/api/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'claude-code', event: 'SessionStart', payload }) });
    const get = async () => (await fetch(`${board.url}/api/state`)).json();
    assert.equal((await get()).counts.sessions, 1);
    time += 2 * 60 * 1000;
    const later = await get();
    assert.deepEqual([later.counts.sessions, later.counts.hiddenSessions, later.groups.flatMap((g) => g.sessions).every((s) => s.hidden)], [0, 1, true]);
  } finally {
    await board.close();
    home.cleanup();
  }
});

test('hidden rows come back: the last 24 hours, or one session\'s agents', () => {
  const older = 25 * 60;
  const value = full(
    [session('on', 'idle', 1, [agent('a1', 'done', 2), agent('a2', 'done', 60), agent('a3', 'done', older)])],
    [session('today', 'done', 90, [agent('a4', 'done', 90)])],
    [session('before', 'done', older)],
  );
  const v = visibleState(value, now, {});
  const list = (o) => shownGroups(v.groups, { now, ...o }).flatMap((g) => g.sessions.flatMap((s) => [s.id, ...s.agents.map((a) => a.id)]));
  assert.deepEqual(list({}), ['on', 'a1']);
  assert.deepEqual(list({ all: true }), ['on', 'a1', 'a2', 'today', 'a4']);
  assert.deepEqual(list({ open: new Set(['on']) }), ['on', 'a1', 'a2', 'a3']);
  assert.equal(shownGroups(v.groups, { now })[0].sessions[0].more, 2);
  assert.equal(hiddenRecent(v.groups, now), 3);
});

