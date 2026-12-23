import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildWork } from '../board/state/work.mjs';

const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/sessions/${name}.json`, import.meta.url), 'utf8'));

// Fake reader over a path → content map. Arrays are transcripts, objects are meta files.
function readerFor(files = {}) {
  return {
    lines: (p) => (Array.isArray(files[p]) ? files[p] : null),
    json: (p) => (files[p] && !Array.isArray(files[p]) ? files[p] : null),
    repoOf: (p) => {
      const m = /^\/work\/repos\/([^/]+)\//.exec(p);
      if (m) return `/work/repos/${m[1]}`;
      const w = /^\/work\/wt\/([^/]+?)-feature\//.exec(p);
      return w ? `/work/repos/${w[1]}` : null;
    },
  };
}
function run(name, extra = {}) {
  const f = fx(name);
  return buildWork(f.events, { now: Date.parse(f.now), reader: readerFor(f.files), ...extra });
}
const sessionOf = (w, i = 0) => w.groups[0].sessions[i];
const ev = (ts, type, o = {}) => {
  const { sessionId = 'sess-0001-xxxxxxxx', agentId = null, cwd = '/work/repos/x', model = null, agentType = null, ...data } = o;
  return { ts, type, sessionId, agentId, parentId: null, agentType, model, cwd, hostSessionId: null, data };
};

test('plain session: row shape, status idle, cost, repo, last message', () => {
  const w = run('plain');
  assert.equal(w.groups.length, 1);
  assert.equal(w.groups[0].cwd, '/work/repos/demo-app');
  const s = sessionOf(w);
  assert.equal(s.status, 'idle');
  assert.equal(s.label, 'Add a settings page to the demo app with dark mode');
  assert.deepEqual(s.repos, ['/work/repos/demo-app']);
  assert.equal(s.lastMessage, 'Settings page added.');
  assert.deepEqual(s.prUrls, ['https://github.com/example/demo-app/pull/7']);
  assert.equal(s.hostSessionId, 'local_aaaa1111');
  assert.equal(s.agents.length, 0);
  assert.ok(s.cost.usd > 0);
  assert.deepEqual(s.cost.unpriced, []);
  assert.equal(s.context.tokens, 100 + 40000);
  assert.ok(s.context.turnUsd > 0);
  assert.equal(s.model, 'claude-sonnet-5-5');
  assert.deepEqual(Object.keys(w.counts).sort(), ['agents', 'agentsRunning', 'costTodayUsd', 'done', 'idle', 'running', 'sessions', 'stale', 'waiting']);
  assert.equal(w.counts.idle, 1);
  assert.ok(Math.abs(w.counts.costTodayUsd - s.cost.usd) < 1e-12);
});

test('three parallel agents: meta links plus one time-fallback link', () => {
  const s = sessionOf(run('parallel-agents'));
  assert.equal(s.agents.length, 4);
  const byId = Object.fromEntries(s.agents.map((a) => [a.id, a]));
  assert.equal(byId['ag-0001-aaa'].label, 'W1 T1: parser');
  assert.equal(byId['ag-0002-bbb'].label, 'W1 T2: renderer');
  assert.equal(byId['ag-0003-ccc'].label, 'W1 T3: docs');
  assert.equal(byId['ag-0003-ccc'].type, 'writer');
  assert.equal(byId['ag-0004-ddd'].label, 'W1 T4: fallback only');
  assert.equal(byId['ag-0004-ddd'].toolUseId, 'tu_d');
  assert.equal(byId['ag-0001-aaa'].toolUseId, 'tu_a');
  assert.equal(byId['ag-0001-aaa'].runId, 'r-20261218-demo');
  assert.ok(s.agents.every((a) => a.status === 'done'));
  assert.deepEqual(s.agents.map((a) => a.id), ['ag-0002-bbb', 'ag-0001-aaa', 'ag-0003-ccc', 'ag-0004-ddd'], 'newest first');
  assert.deepEqual(s.runIds, ['r-20261218-demo']);
  assert.equal(byId['ag-0003-ccc'].model, 'claude-sonnet-5-5', 'model from transcript');
  assert.ok(s.agents.every((a) => a.cost.usd > 0));
  assert.ok(s.cost.usd > s.agents.reduce((n, a) => n + a.cost.usd, 0), 'session cost includes main transcript');
  assert.equal(s.status, 'idle');
});

test('meta link wins over time order; a call links at most one agent', () => {
  const f = fx('parallel-agents');
  // Without meta files, the three agents take the oldest calls in order, the fourth gets what is left.
  const noMeta = Object.fromEntries(Object.entries(f.files).filter(([p]) => !p.endsWith('.meta.json')));
  const s = sessionOf(buildWork(f.events, { now: Date.parse(f.now), reader: readerFor(noMeta) }));
  const tus = s.agents.map((a) => a.toolUseId);
  assert.equal(new Set(tus).size, 4);
  assert.equal(s.agents.find((a) => a.id === 'ag-0004-ddd').toolUseId, 'tu_a');
});

test('fallback ignores calls more than 10 min before the agent or later than 2 s after', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'tool.pre', { tool_name: 'Agent', tool_use_id: 'old', description: 'too old' }),
    ev('2026-12-18T10:20:00Z', 'agent.start', { agentId: 'ag-late-001', agentType: 'builder' }),
    ev('2026-12-18T10:20:10Z', 'tool.pre', { tool_name: 'Agent', tool_use_id: 'later', description: 'too late' }),
  ];
  const a = sessionOf(buildWork(evs, { now: Date.parse('2026-12-18T10:20:30Z'), reader: {} })).agents[0];
  assert.equal(a.toolUseId, null);
  assert.equal(a.label, 'builder');
  const b = buildWork([ev('2026-12-18T10:20:00Z', 'tool.post', { agentId: 'zzzzzzzzzz', tool_name: 'Read' })], { now: 0 });
  assert.equal(sessionOf(b).agents[0].label, 'agent zzzzzzzz');
});

test('stale agent and stale session', () => {
  const s = sessionOf(run('stale-agent'));
  assert.equal(s.agents[0].status, 'stale');
  assert.equal(s.agents[0].label, 'investigate flake');
  assert.equal(s.status, 'stale');
});

test('open Bash call keeps agent and session running; a Bash open over 12 min does not', () => {
  const s = sessionOf(run('open-bash'));
  const byId = Object.fromEntries(s.agents.map((a) => [a.id, a]));
  assert.equal(byId['ag-bash-1'].status, 'running');
  assert.equal(byId['ag-bash-2'].status, 'stale');
  assert.equal(s.status, 'running');
  // session-level Bash: open → running, closed → stale
  const open = [ev('2026-12-18T10:00:00Z', 'prompt', {}), ev('2026-12-18T10:01:00Z', 'tool.pre', { tool_name: 'Bash', tool_use_id: 'b1' })];
  const now = Date.parse('2026-12-18T10:08:00Z');
  assert.equal(sessionOf(buildWork(open, { now, reader: {} })).status, 'running');
  const closed = [...open, ev('2026-12-18T10:01:30Z', 'tool.post', { tool_name: 'Bash', tool_use_id: 'b1' })];
  assert.equal(sessionOf(buildWork(closed, { now, reader: {} })).status, 'stale');
  assert.equal(sessionOf(buildWork(open, { now: Date.parse('2026-12-18T10:20:00Z'), reader: {} })).status, 'stale');
});

test('staleSeconds comes from config', () => {
  const evs = [ev('2026-12-18T10:00:00Z', 'prompt')];
  const now = Date.parse('2026-12-18T10:02:00Z');
  assert.equal(sessionOf(buildWork(evs, { now, reader: {} })).status, 'running');
  assert.equal(sessionOf(buildWork(evs, { now, reader: {}, config: { staleSeconds: 60 } })).status, 'stale');
});

test('waiting session: permission_prompt, cleared by the next prompt', () => {
  const w = sessionOf(run('waiting'));
  assert.equal(w.status, 'waiting');
  assert.equal(w.attention, true);
  const c = sessionOf(run('waiting-cleared'));
  assert.equal(c.attention, false);
  assert.equal(c.status, 'running');
});

test('attention is also cleared by tool events and stop; other notifications do not set it', () => {
  const base = [ev('2026-12-18T10:00:00Z', 'prompt'), ev('2026-12-18T10:00:01Z', 'notify', { notification_type: 'agent_needs_input' })];
  const now = Date.parse('2026-12-18T10:00:05Z');
  const st = (extra) => sessionOf(buildWork([...base, ...extra], { now, reader: {} })).status;
  assert.equal(st([]), 'waiting');
  assert.equal(st([ev('2026-12-18T10:00:02Z', 'tool.pre', { tool_name: 'Read' })]), 'running');
  assert.equal(st([ev('2026-12-18T10:00:02Z', 'tool.post', { tool_name: 'Read' })]), 'running');
  assert.equal(st([ev('2026-12-18T10:00:02Z', 'stop')]), 'idle');
  const idle = [ev('2026-12-18T10:00:00Z', 'prompt'), ev('2026-12-18T10:00:01Z', 'notify', { notification_type: 'idle_prompt' })];
  assert.equal(sessionOf(buildWork(idle, { now, reader: {} })).status, 'running');
  for (const t of ['elicitation_dialog', 'elicitation_url_dialog', 'permission_prompt']) {
    assert.equal(sessionOf(buildWork([ev('2026-12-18T10:00:00Z', 'notify', { notification_type: t })], { now, reader: {} })).status, 'waiting');
  }
});

test('an agent with attention is waiting and makes its session waiting', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt'),
    ev('2026-12-18T10:00:01Z', 'agent.start', { agentId: 'ag-wait-001' }),
    ev('2026-12-18T10:00:02Z', 'notify', { agentId: 'ag-wait-001', notification_type: 'permission_prompt' }),
  ];
  const s = sessionOf(buildWork(evs, { now: Date.parse('2026-12-18T10:00:05Z'), reader: {} }));
  assert.equal(s.agents[0].status, 'waiting');
  assert.equal(s.status, 'waiting');
});

test('session.end → done, agents still running become stopped; a new prompt reopens', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt'),
    ev('2026-12-18T10:00:01Z', 'agent.start', { agentId: 'ag-run-0001' }),
    ev('2026-12-18T10:00:02Z', 'agent.start', { agentId: 'ag-done-001' }),
    ev('2026-12-18T10:00:03Z', 'agent.stop', { agentId: 'ag-done-001' }),
    ev('2026-12-18T10:00:04Z', 'session.end'),
  ];
  const now = Date.parse('2026-12-18T10:00:10Z');
  const s = sessionOf(buildWork(evs, { now, reader: {} }));
  assert.equal(s.status, 'done');
  assert.equal(s.endedAt, Date.parse('2026-12-18T10:00:04Z'));
  const by = Object.fromEntries(s.agents.map((a) => [a.id, a.status]));
  assert.deepEqual(by, { 'ag-run-0001': 'stopped', 'ag-done-001': 'done' });
  const again = sessionOf(buildWork([...evs, ev('2026-12-18T10:00:08Z', 'prompt')], { now, reader: {} }));
  assert.equal(again.status, 'running');
});

test('idle: turn closed while an agent is still running; counted in agentsRunning', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt'),
    ev('2026-12-18T10:00:01Z', 'agent.start', { agentId: 'ag-bg-00001' }),
    ev('2026-12-18T10:00:02Z', 'stop'),
  ];
  const w = buildWork(evs, { now: Date.parse('2026-12-18T10:00:30Z'), reader: {} });
  assert.equal(sessionOf(w).status, 'idle');
  assert.equal(w.counts.agentsRunning, 1);
  assert.equal(w.counts.agents, 1);
});

test('failed Agent call marks its agent failed', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt'),
    ev('2026-12-18T10:00:01Z', 'tool.pre', { tool_name: 'Agent', tool_use_id: 'tu_f', description: 'doomed' }),
    ev('2026-12-18T10:00:02Z', 'agent.start', { agentId: 'ag-fail-001', agentType: 'builder', agent_transcript_path: '/t/a.jsonl' }),
    ev('2026-12-18T10:00:09Z', 'tool.fail', { tool_name: 'Agent', tool_use_id: 'tu_f' }),
  ];
  const reader = readerFor({ '/t/a.meta.json': { toolUseId: 'tu_f' } });
  const a = sessionOf(buildWork(evs, { now: Date.parse('2026-12-18T10:00:10Z'), reader })).agents[0];
  assert.equal(a.status, 'failed');
  assert.equal(a.label, 'doomed');
});

test('label order: live name, custom-title, ai-title, first prompt, session id', () => {
  const evs = [ev('2026-12-18T10:00:00Z', 'prompt', { prompt: 'x'.repeat(120), transcript_path: '/t/main.jsonl' })];
  const now = Date.parse('2026-12-18T10:00:30Z');
  const lines = [
    JSON.stringify({ type: 'ai-title', aiTitle: 'AI first' }),
    JSON.stringify({ type: 'custom-title', customTitle: 'Renamed once' }),
    JSON.stringify({ type: 'ai-title', aiTitle: 'AI last' }),
    JSON.stringify({ type: 'custom-title', customTitle: 'Renamed last' }),
    'not json',
  ];
  const reader = readerFor({ '/t/main.jsonl': lines });
  const live = { takenAt: now - 1000, items: [{ sessionId: 'sess-0001-xxxxxxxx', name: 'Live name', status: 'running' }] };
  assert.equal(sessionOf(buildWork(evs, { now, reader, liveAgents: live })).label, 'Live name');
  assert.equal(sessionOf(buildWork(evs, { now, reader })).label, 'Renamed last');
  const aiOnly = readerFor({ '/t/main.jsonl': [JSON.stringify({ type: 'ai-title', title: 'AI via title' })] });
  assert.equal(sessionOf(buildWork(evs, { now, reader: aiOnly })).label, 'AI via title');
  assert.equal(sessionOf(buildWork(evs, { now, reader: {} })).label, 'x'.repeat(80));
  const bare = [ev('2026-12-18T10:00:00Z', 'stop')];
  assert.equal(sessionOf(buildWork(bare, { now, reader: {} })).label, 'session sess-000');
});

test('repos come from edited file paths (worktrees collapse to the main repo), not from cwd', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'tool.pre', { tool_name: 'Edit', file_path: '/work/repos/alpha/a.ts', tool_use_id: 'e1' }),
    ev('2026-12-18T10:00:01Z', 'tool.pre', { tool_name: 'Edit', file_path: '/work/wt/alpha-feature/b.ts', tool_use_id: 'e2' }),
    ev('2026-12-18T10:00:02Z', 'tool.pre', { tool_name: 'Edit', file_path: '/work/repos/beta/c.ts', tool_use_id: 'e3', agentId: 'ag-repo-0001' }),
    ev('2026-12-18T10:00:03Z', 'tool.pre', { tool_name: 'Write', file_path: '/etc/outside', tool_use_id: 'e4' }),
  ];
  const s = sessionOf(buildWork(evs, { now: Date.parse('2026-12-18T10:01:00Z'), reader: readerFor() }));
  assert.deepEqual(s.repos, ['/work/repos/alpha', '/work/repos/beta']);
  assert.equal(s.cwd, '/work/repos/x');
  const none = sessionOf(buildWork([ev('2026-12-18T10:00:00Z', 'prompt')], { now: 0, reader: {} }));
  assert.deepEqual(none.repos, []);
});

test('groups: one per cwd, last prompt first; sessions too', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt', { sessionId: 's-old', cwd: '/g/one' }),
    ev('2026-12-18T10:05:00Z', 'prompt', { sessionId: 's-new', cwd: '/g/two' }),
    ev('2026-12-18T10:06:00Z', 'prompt', { sessionId: 's-mid', cwd: '/g/one' }),
    ev('2026-12-18T10:04:00Z', 'prompt', { sessionId: 's-oldest', cwd: '/g/one' }),
  ];
  const w = buildWork(evs, { now: Date.parse('2026-12-18T10:07:00Z'), reader: {} });
  assert.deepEqual(w.groups.map((g) => g.cwd), ['/g/one', '/g/two']);
  assert.deepEqual(w.groups[0].sessions.map((s) => s.id), ['s-mid', 's-oldest', 's-old']);
  assert.equal(w.groups[0].name, 'one');
});

test('order: tool activity and automatic prompts move nothing; active agents come first', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt', { sessionId: 's-a', cwd: '/g/a' }),
    ev('2026-12-18T10:01:00Z', 'prompt', { sessionId: 's-b', cwd: '/g/b' }),
    ev('2026-12-18T10:02:00Z', 'agent.start', { sessionId: 's-a', cwd: '/g/a', agentId: 'one', agentType: 'x' }),
    ev('2026-12-18T10:02:10Z', 'agent.start', { sessionId: 's-a', cwd: '/g/a', agentId: 'two', agentType: 'x' }),
    ev('2026-12-18T10:02:20Z', 'agent.start', { sessionId: 's-a', cwd: '/g/a', agentId: 'three', agentType: 'x' }),
    ev('2026-12-18T10:02:30Z', 'agent.stop', { sessionId: 's-a', cwd: '/g/a', agentId: 'one', agentType: 'x' }),
    ev('2026-12-18T10:02:40Z', 'prompt', { sessionId: 's-a', cwd: '/g/a', prompt: '<task-notification>done</task-notification>' }),
  ];
  const w = buildWork(evs, { now: Date.parse('2026-12-18T10:03:00Z'), reader: {} });
  assert.deepEqual(w.groups.map((g) => g.cwd), ['/g/b', '/g/a']);
  assert.deepEqual(w.groups[1].sessions[0].agents.map((a) => a.id), ['three', 'two', 'one']);
});

test('a resumed agent runs again, then is done again and sorts by its last run', () => {
  const ag = (ts, type, agentId, o = {}) => ev(`2026-12-18T10:${ts}Z`, type, { agentId, agentType: 'x', ...o });
  const evs = [
    ev('2026-12-18T10:00:00Z', 'tool.pre', { tool_name: 'Agent', tool_use_id: 'c1', description: 'build' }),
    ag('00:01', 'agent.start', 'build'),
    ag('01:00', 'agent.stop', 'build'),
    ag('01:00.1', 'tool.post', 'build', { tool_name: 'Read', tool_use_id: 'late' }),
    ev('2026-12-18T10:01:01Z', 'tool.post', { tool_name: 'Agent', tool_use_id: 'c1' }),
    ag('02:00', 'agent.start', 'review'),
    ag('03:00', 'agent.stop', 'review'),
    ag('04:00', 'agent.start', 'build'),
    ag('05:00', 'agent.stop', 'build'),
  ];
  const at = (n, now) => sessionOf(buildWork(evs.slice(0, n), { now: Date.parse(`2026-12-18T10:${now}Z`), reader: {} })).agents;
  assert.deepEqual(at(7, '03:10').map((a) => [a.id, a.status]), [['review', 'done'], ['build', 'done']]);
  const again = at(8, '04:10');
  assert.deepEqual(again.map((a) => [a.id, a.status]), [['build', 'running'], ['review', 'done']]);
  assert.equal(again[0].stoppedAt, null);
  assert.deepEqual(at(9, '05:10').map((a) => [a.id, a.status]), [['build', 'done'], ['review', 'done']]);
});

test('liveAgents: fresh snapshot sets label and waiting; one older than 60 s is ignored', () => {
  const evs = [ev('2026-12-18T10:00:00Z', 'prompt')];
  const now = Date.parse('2026-12-18T10:00:30Z');
  const snap = (age) => ({ takenAt: now - age, items: [{ sessionId: 'sess-0001-xxxxxxxx', name: 'Live', status: 'waiting' }] });
  const fresh = sessionOf(buildWork(evs, { now, reader: {}, liveAgents: snap(5000) }));
  assert.equal(fresh.status, 'waiting');
  assert.equal(fresh.label, 'Live');
  assert.equal(fresh.live, true);
  const old = sessionOf(buildWork(evs, { now, reader: {}, liveAgents: snap(61000) }));
  assert.equal(old.status, 'running');
  assert.notEqual(old.label, 'Live');
  assert.equal(old.live, false);
  assert.equal(sessionOf(buildWork(evs, { now, reader: {}, liveAgents: [] })).status, 'running');
});

test('cost, context tokens and unpriced models', () => {
  const evs = [ev('2026-12-18T10:00:00Z', 'prompt', { transcript_path: '/t/m.jsonl' })];
  const big = JSON.stringify({ type: 'assistant', message: { id: 'a', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 320000, cache_creation_input_tokens: 0 } } });
  const odd = JSON.stringify({ type: 'assistant', message: { id: 'b', model: 'mystery-model', usage: { input_tokens: 5, output_tokens: 5 } } });
  const now = Date.parse('2026-12-18T10:00:30Z');
  const s1 = sessionOf(buildWork(evs, { now, reader: readerFor({ '/t/m.jsonl': [big] }) }));
  assert.equal(s1.context.tokens, 320010);
  assert.ok(Math.abs(s1.context.turnUsd - (320010 * 0.2) / 1e6) < 1e-9);
  const s2 = sessionOf(buildWork(evs, { now, reader: readerFor({ '/t/m.jsonl': [big, odd] }) }));
  assert.deepEqual(s2.cost.unpriced, ['mystery-model']);
  assert.equal(s1.context.band, undefined);
});

test('costTodayUsd only counts sessions active on now\'s local day', () => {
  const lines = [JSON.stringify({ type: 'assistant', message: { id: 'a', model: 'claude-sonnet-5-5', usage: { input_tokens: 1000000, output_tokens: 0 } } })];
  const reader = readerFor({ '/t/today.jsonl': lines, '/t/old.jsonl': lines });
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt', { sessionId: 's-today', transcript_path: '/t/today.jsonl' }),
    ev('2026-12-10T10:00:00Z', 'prompt', { sessionId: 's-old', transcript_path: '/t/old.jsonl' }),
  ];
  const w = buildWork(evs, { now: Date.parse('2026-12-18T10:30:00Z'), reader });
  assert.ok(Math.abs(w.counts.costTodayUsd - 2) < 1e-9);
});

test('model: latest event model wins, else transcript', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt', { model: 'claude-opus-5-5' }),
    ev('2026-12-18T10:00:01Z', 'stop', { model: 'claude-sonnet-5-5' }),
  ];
  assert.equal(sessionOf(buildWork(evs, { now: 0, reader: {} })).model, 'claude-sonnet-5-5');
});

test('prUrls are de-duplicated and capped at 10', () => {
  const urls = Array.from({ length: 14 }, (_, i) => `https://github.com/example/r/pull/${i + 1}`);
  const evs = [ev('2026-12-18T10:00:00Z', 'stop', { pr_urls: urls }), ev('2026-12-18T10:00:01Z', 'stop', { pr_urls: [urls[0]] })];
  const s = sessionOf(buildWork(evs, { now: 0, reader: {} }));
  assert.equal(s.prUrls.length, 10);
  assert.equal(new Set(s.prUrls).size, 10);
});

test('garbage input never throws', () => {
  const junk = [null, undefined, 42, 'str', [], {}, { type: 'prompt' }, { sessionId: 7 }, ev('not a date', 'weird.type'), ev('2026-12-18T10:00:00Z', 'tool.pre', { agentId: 5 }), { ...ev('2026-12-18T10:00:00Z', 'prompt'), data: 'oops' }, { ...ev('2026-12-18T10:00:00Z', 'tool.pre'), data: null }];
  assert.doesNotThrow(() => buildWork(junk, { now: 1, reader: {} }));
  for (const bad of [null, undefined, 'x', {}, 5]) {
    const w = buildWork(bad, { now: 1 });
    assert.deepEqual(w.groups, []);
    assert.equal(w.counts.sessions, 0);
  }
  assert.doesNotThrow(() => buildWork(junk));
  assert.doesNotThrow(() => buildWork(junk, null));
  const throwing = { lines: () => { throw new Error('x'); }, json: () => { throw new Error('x'); }, repoOf: () => { throw new Error('x'); } };
  const evs = [
    ev('2026-12-18T10:00:00Z', 'tool.pre', { agentId: 'ag-throw-001', file_path: '/a/b', agent_transcript_path: '/t/a.jsonl', transcript_path: '/t/m.jsonl' }),
  ];
  const s = sessionOf(buildWork(evs, { now: 1, reader: throwing, liveAgents: 'nope' }));
  assert.equal(s.agents.length, 1);
  assert.deepEqual(s.repos, []);
  const weird = readerFor();
  weird.lines = () => 'not an array';
  weird.json = () => 7;
  assert.doesNotThrow(() => buildWork(evs, { now: 1, reader: weird }));
});

test('out-of-order events are sorted by ts', () => {
  const evs = [ev('2026-12-18T10:00:05Z', 'stop'), ev('2026-12-18T10:00:00Z', 'prompt')];
  assert.equal(sessionOf(buildWork(evs, { now: Date.parse('2026-12-18T10:00:10Z'), reader: {} })).status, 'idle');
});

test('a background Agent call that returns at launch leaves its agent running; a foreground one marks it done', () => {
  const evs = (background, launched) => [
    ev('2026-12-18T10:00:00Z', 'prompt'),
    ev('2026-12-18T10:00:01Z', 'tool.pre', { tool_name: 'Agent', tool_use_id: 'tu_bg', description: 'bg job', background }),
    ev('2026-12-18T10:00:02Z', 'agent.start', { agentId: 'ag-bg-0001', agentType: 'builder', agent_transcript_path: '/t/bg.jsonl' }),
    ev('2026-12-18T10:00:03Z', 'tool.post', { tool_name: 'Agent', tool_use_id: 'tu_bg', background: launched }),
  ];
  const reader = readerFor({ '/t/bg.meta.json': { toolUseId: 'tu_bg' } });
  const now = Date.parse('2026-12-18T10:00:10Z');
  assert.equal(sessionOf(buildWork(evs(true), { now, reader })).agents[0].status, 'running');
  assert.equal(sessionOf(buildWork(evs(false), { now, reader })).agents[0].status, 'done');
  // Often only the response says it runs in the background.
  assert.equal(sessionOf(buildWork(evs(false, true), { now, reader })).agents[0].status, 'running');
});

test('a stop with no agent type and nothing before it is not a helper', () => {
  const evs = [
    ev('2026-12-18T10:00:00Z', 'prompt'),
    ev('2026-12-18T10:00:01Z', 'tool.pre', { tool_name: 'Agent', tool_use_id: 'tu_x' }),
    ev('2026-12-18T10:00:02Z', 'agent.stop', { agentId: 'suggestion', last_assistant_message: 'commit it' }),
    ev('2026-12-18T10:00:03Z', 'agent.stop', { agentId: 'real', agentType: 'agent-fleet:scout' }),
  ];
  const w = buildWork(evs, { now: Date.parse('2026-12-18T10:00:04Z'), reader: {} });
  assert.deepEqual(sessionOf(w).agents.map((a) => [a.id, a.toolUseId]), [['real', 'tu_x']]);
  assert.equal(w.counts.agents, 1);
});
