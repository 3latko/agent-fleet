import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, symlinkSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { tempHome, tempRepo, ROOT } from './helpers.mjs';
process.env.FLEET_LIVE = 'off';
process.env.FLEET_GITHUB = 'off';
import { startBoard } from '../board/server.mjs';
import { sseClients } from '../board/routes.mjs';
import { createState, fsReader, startLiveOverlay } from '../board/state/index.mjs';
import { appendEvent } from '../lib/journal.mjs';

const FIX = join(ROOT, 'test', 'fixtures', 'hook-inputs');
const wrap = (p) => ({ source: 'claude-code', event: p.hook_event_name ?? null, payload: p });
const hookFiles = readdirSync(FIX).filter((f) => f.endsWith('.json')).sort();
const hook = (f) => JSON.parse(readFileSync(join(FIX, f), 'utf8'));
const order = ['SessionStart', 'UserPromptSubmit', 'PreToolUse-Agent', 'SubagentStart', 'SubagentStop', 'Stop'];

async function withBoard(fn) {
  const home = tempHome();
  const board = await startBoard({ port: 0, home: home.dir });
  try {
    await fn(board, home);
  } finally {
    await board.close();
    home.cleanup();
  }
}
const post = (board, payload) =>
  fetch(`${board.url}/api/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(wrap(payload)) });
const getJson = async (board, path) => {
  const r = await fetch(board.url + path);
  return { status: r.status, body: await r.json() };
};

// Minimal SSE client: collects {event, data, at} messages.
async function openStream(board) {
  const ac = new AbortController();
  const res = await fetch(`${board.url}/api/stream`, { signal: ac.signal });
  const msgs = [];
  const t0 = Date.now();
  (async () => {
    const dec = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (ev) msgs.push({ event: ev, data: JSON.parse(data), at: Date.now() - t0 });
        }
      }
    } catch {
      // aborted
    }
  })();
  return { res, msgs, close: () => ac.abort() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const eventCount = (state) => state.counts; // sessions' agents are in groups

test('/api/state has the session, its agents and counts', async () => {
  await withBoard(async (board) => {
    for (const name of order) assert.equal((await post(board, hook(`${name}.json`))).status, 202);
    const { status, body } = await getJson(board, '/api/state');
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ['counts', 'groups', 'links']);
    const s = body.groups[0].sessions[0];
    assert.equal(s.id, 'sess-aaaa1111');
    assert.equal(s.agents.length >= 1, true);
    assert.equal(body.counts.sessions, 1);
    assert.equal(body.counts.agents >= 1, true);
  });
});

test('SSE sends boot, state, prs on connect', async () => {
  await withBoard(async (board) => {
    const s = await openStream(board);
    await sleep(150);
    assert.equal(s.res.headers.get('content-type'), 'text/event-stream');
    assert.equal(s.res.headers.get('cache-control'), 'no-cache');
    assert.deepEqual(s.msgs.map((m) => m.event), ['boot', 'state', 'prs']);
    assert.deepEqual(s.msgs[0].data, { bootId: board.bootId });
    // M4 replaced the M3 placeholder {status:'off'} with the real PR payload; polling is off in tests.
    assert.equal(s.msgs[2].data.status, 'off');
    assert.ok(Array.isArray(s.msgs[2].data.prs));
    assert.ok(Array.isArray(s.msgs[1].data.groups));
    s.close();
  });
});

test('five quick posts give at most 2 state messages in 600 ms, the last with all 5', async () => {
  await withBoard(async (board) => {
    const s = await openStream(board);
    await sleep(100);
    const files = ['SessionStart', 'UserPromptSubmit', 'PreToolUse-Agent', 'SubagentStart', 'Stop'];
    for (const f of files) await post(board, hook(`${f}.json`));
    await sleep(700);
    const states = s.msgs.filter((m) => m.event === 'state');
    assert.ok(states.length <= 3, `got ${states.length}`); // connect + trailing + (at most one more)
    const within = states.filter((m) => m.at <= 600);
    assert.ok(within.length <= 2, `got ${within.length} in 600ms`);
    const last = states[states.length - 1].data;
    const total = last.groups.flatMap((g) => g.sessions).length;
    assert.equal(total, 1);
    assert.equal(board.store.events().length, 5);
    // the last message reflects all 5 events: the Stop closed the turn
    assert.equal(last.groups[0].sessions[0].status, 'idle');
    s.close();
  });
});

test('a disconnecting client is cleaned up', async () => {
  await withBoard(async (board) => {
    for (let i = 0; i < 40 && sseClients() > 0; i++) await sleep(50); // streams of earlier tests
    const before = sseClients();
    const s = await openStream(board);
    await sleep(100);
    assert.equal(sseClients(), before + 1);
    s.close();
    for (let i = 0; i < 20 && sseClients() > before; i++) await sleep(50);
    assert.equal(sseClients(), before);
  });
});

const RUN = '20261218-1000-demo-run';
function writeRun(home) {
  const long = 'B'.repeat(2500);
  const started = appendEvent(RUN, 'run_started', { workflow: 'ship', tier: 1 });
  const del = appendEvent(RUN, 'delegation', { sessionId: 'sess-aaaa1111', cwd: '/work/demo', agent: 'builder', description: 'T1 login', toolUseId: 'toolu_agent01', brief: long }, { causedBy: started.seq });
  const done = appendEvent(RUN, 'delegation_done', { sessionId: 'sess-aaaa1111', toolUseId: 'toolu_agent01', status: 'done', result: 'status: done\nall good', prUrls: ['https://github.com/example-org/demo/pull/42'] }, { causedBy: del.seq });
  const tier = appendEvent(RUN, 'tier', { tier: 2, previous: 1, note: 'bigger' }, { causedBy: started.seq });
  appendEvent(RUN, 'decision', { id: 'D9', text: 'journal decision' });
  const end = appendEvent(RUN, 'run_ended', { outcome: 'merged', prUrl: 'https://github.com/example-org/demo/pull/42' }, { causedBy: tier.seq });
  writeFileSync(join(home, 'runs', RUN, 'plan.md'), '# Plan\n- **D1** use SSE\nD2: no polling\nnot a decision\n');
  return { started, del, done, tier, end, long };
}

test('run details, links, tiers, brief text and path safety', async () => {
  await withBoard(async (board, home) => {
    for (const name of order) await post(board, hook(`${name}.json`));
    const r = writeRun(home.dir);

    const { status, body } = await getJson(board, `/api/runs/${RUN}`);
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ['agents', 'decisions', 'events', 'runId', 'tree']);
    // The journal is an old one: its tier events are read, and nothing about them is shown.
    assert.doesNotMatch(JSON.stringify({ events: body.events, tree: body.tree }), /tier/);
    assert.equal(body.tree.length, 2); // run_started (root) and the decision line (no causedBy)
    const root = body.tree[0];
    assert.equal(root.kind, 'run_started');
    assert.deepEqual(root.children.map((c) => c.kind), ['delegation', 'run_ended']);
    assert.equal(root.children[0].children[0].kind, 'delegation_done');
    assert.equal(typeof root.children[0].summary, 'string');
    assert.equal(body.agents.length, 1);
    const a = body.agents[0];
    assert.equal(a.seq, r.del.seq);
    assert.equal(a.toolUseId, 'toolu_agent01');
    assert.equal(a.hasBrief, true);
    assert.equal(a.hasResult, true);
    assert.ok(a.status);
    assert.equal(JSON.stringify(body).includes(r.long), false);
    assert.equal(JSON.stringify(body).includes('briefFile'), false);
    assert.deepEqual(body.decisions.slice(0, 2), ['- **D1** use SSE', 'D2: no polling']);
    assert.ok(body.decisions.includes('D9: journal decision'));

    const st = (await getJson(board, '/api/state')).body;
    assert.doesNotMatch(JSON.stringify(st.links), /tier/);
    assert.deepEqual(st.links.runs[RUN], { sessions: ['sess-aaaa1111'], prUrl: 'https://github.com/example-org/demo/pull/42' });
    assert.ok(st.links.sessions['sess-aaaa1111'].includes(RUN));
    assert.ok(st.links.sessions['sess-aaaa1111'].includes('20261217-1830-fix-login')); // from the prompt's run id

    const t = await fetch(`${board.url}/api/runs/${RUN}/text/brief/${r.del.seq}`);
    assert.equal(t.status, 200);
    assert.equal(t.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(t.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await t.text(), r.long);
    const rr = await fetch(`${board.url}/api/runs/${RUN}/text/result/${r.done.seq}`);
    assert.equal(await rr.text(), 'status: done\nall good');
    assert.equal((await fetch(`${board.url}/api/runs/${RUN}/text/brief/${r.tier.seq}`)).status, 404);
    assert.equal((await fetch(`${board.url}/api/runs/${RUN}/text/brief/999`)).status, 404);

    assert.equal((await getJson(board, '/api/runs/not-a-run')).status, 400);
    assert.equal((await getJson(board, '/api/runs/20261218-1000-nope')).status, 404);

    // escape attempts: ../ and a symlink out of the run folder
    const secret = join(home.dir, 'secret.txt');
    writeFileSync(secret, 'top secret');
    const dir = join(home.dir, 'runs', RUN);
    symlinkSync(secret, join(dir, 'link.txt'));
    const lines = [
      { v: 1, seq: 50, ts: new Date().toISOString(), runId: RUN, kind: 'delegation', causedBy: null, briefFile: join(dir, '..', '..', 'secret.txt') },
      { v: 1, seq: 51, ts: new Date().toISOString(), runId: RUN, kind: 'delegation', causedBy: null, briefFile: join(dir, 'link.txt') },
      { v: 1, seq: 52, ts: new Date().toISOString(), runId: RUN, kind: 'delegation', causedBy: null, briefFile: '../../secret.txt' },
    ];
    writeFileSync(join(dir, 'journal.jsonl'), readFileSync(join(dir, 'journal.jsonl'), 'utf8') + lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    for (const n of [50, 51, 52]) {
      const res = await fetch(`${board.url}/api/runs/${RUN}/text/brief/${n}`);
      assert.equal(res.status, 403, `seq ${n}`);
      assert.equal((await res.text()).includes('top secret'), false);
    }
  });
});

test('live overlay labels a session; a failing source keeps the last snapshot', async () => {
  const home = tempHome();
  try {
    const { createStore } = await import('../board/store.mjs');
    const store = createStore({ file: join(home.dir, 'events.ndjson') });
    const t = Date.parse('2026-12-18T12:00:00Z');
    const mk = (type, extra = {}) => ({ ts: new Date(t - 5000).toISOString(), type, sessionId: 'sess-live-1', agentId: null, parentId: null, agentType: null, model: null, cwd: '/work/demo', hostSessionId: null, data: {}, ...extra });
    store.append(mk('session.start'));
    store.append(mk('prompt', { data: { prompt: 'hello there' } }));
    let fail = false;
    const source = async () => {
      if (fail) throw new Error('boom');
      return { takenAt: t, items: [{ sessionId: 'sess-live-1', name: 'My live name', status: 'running' }] };
    };
    const state = createState({ store, config: {}, home: home.dir, now: () => t, reader: { lines: () => null, json: () => null, repoOf: () => null } });
    assert.notEqual(state.get().groups[0].sessions[0].label, 'My live name');
    const stop = startLiveOverlay(state, { intervalMs: 20, source });
    await sleep(80);
    assert.equal(state.get().groups[0].sessions[0].label, 'My live name');
    fail = true;
    await sleep(80);
    assert.equal(state.getLive().items[0].name, 'My live name');
    assert.equal(state.get().groups[0].sessions[0].label, 'My live name');
    stop();
  } finally {
    home.cleanup();
  }
});

test('fsReader.repoOf finds the main repo from a repo and from a linked worktree', () => {
  const repo = tempRepo();
  const wt = join(tmpdir(), `fleet-wt-${process.pid}-${Date.now()}`);
  try {
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat', wt], { cwd: repo, stdio: 'ignore' });
    mkdirSync(join(wt, 'sub'), { recursive: true });
    const r = fsReader();
    const main = realpathSync(repo);
    assert.equal(r.repoOf(join(repo, 'README.md')), main);
    assert.equal(r.repoOf(join(wt, 'README.md')), main);
    assert.equal(r.repoOf(join(wt, 'sub', 'x.txt')), main);
    assert.equal(r.repoOf(join(tmpdir(), 'definitely', 'missing', 'file.txt')), null);
    assert.equal(r.lines('/nope/x.jsonl'), null);
    assert.equal(r.json('/nope/x.json'), null);
  } finally {
    rmSync(wt, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the PR url that `fleet run pr` journals links the run, and a ci event shows its result', async () => {
  await withBoard(async (board) => {
    const id = '20261222-1200-pr-link';
    appendEvent(id, 'run_started', { workflow: 'ship' });
    appendEvent(id, 'step', { step: 'pr', status: 'done', prUrl: 'https://github.com/example-org/demo/pull/7' });
    appendEvent(id, 'ci', { pr: 7, result: 'pass' });
    const st = (await getJson(board, '/api/state')).body;
    assert.equal(st.links.runs[id].prUrl, 'https://github.com/example-org/demo/pull/7');
    const { body } = await getJson(board, `/api/runs/${id}`);
    assert.deepEqual(body.tree.map((n) => n.summary).filter((x) => x.startsWith('ci')), ['ci pass']);
  });
});
