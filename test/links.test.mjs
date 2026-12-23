import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkPrs, linkedPrUrls, recentFleetSession, RULES } from '../board/state/links.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const RUN = '20261218-0900-fix-login';
const RUN2 = '20261218-1000-other';
const SID = 'sess-0001-xxxxxxxx';
const SID2 = 'sess-0002-yyyyyyyy';
const URL5 = 'https://github.com/Example/Demo-App/pull/5';

const pr = (o = {}) => ({
  key: 'github.com/example/demo-app#5',
  repo: 'example/demo-app',
  number: 5,
  url: URL5,
  headRef: 'feature/settings-page',
  state: 'OPEN',
  trailers: [],
  ...o,
});
const ev = (type, o = {}) => {
  const { sessionId = SID, agentId = null, cwd = '/work/other', ts = '2026-12-18T11:00:00Z', ...data } = o;
  return { ts, type, sessionId, agentId, parentId: null, agentType: null, model: null, cwd, hostSessionId: null, data };
};
const session = (o = {}) => ({ id: SID, hostSessionId: 'host-1', cwd: '/work/other', repos: [], prUrls: [], runIds: [], lastTs: NOW, live: false, agents: [], ...o });
const workOf = (...sessions) => ({ groups: [{ cwd: '/work', name: 'work', lastTs: NOW, sessions }], counts: {} });
const link = (prs, o = {}) => linkPrs(prs, { work: workOf(), journals: [], events: [], now: NOW, ...o });
const only = (r, key = 'github.com/example/demo-app#5') => r.byPr[key];

test('RULES are ordered 10..1', () => {
  assert.deepEqual(RULES.map((r) => r.strength), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  assert.deepEqual(RULES.map((r) => r.id), ['trailer', 'branch', 'journal_url', 'prompt_url', 'prompt_ref', 'pr_create', 'gh_command', 'git_push', 'agent_description', 'worktree']);
});

test('trailer links the run and spreads to its sessions', () => {
  const r = link([pr({ trailers: [{ oid: 'a', agentRun: RUN, agent: 'x', model: 'y' }] })], {
    work: workOf(session({ runIds: [RUN], agents: [{ id: 'ag1', runId: RUN }] })),
    journals: [[RUN, [{ kind: 'delegation', sessionId: SID2 }]]],
  });
  const links = only(r);
  assert.equal(links.length, 3);
  assert.ok(links.every((l) => l.rule === 'trailer' && l.strength === 10 && l.runId === RUN));
  assert.deepEqual(links.map((l) => l.sessionId).sort(), [null, SID, SID2].sort());
  assert.equal(links.find((l) => l.sessionId === SID).agentId, 'ag1');
  assert.deepEqual(r.bySession[SID], [{ key: 'github.com/example/demo-app#5', rule: 'trailer', strength: 10 }]);
  assert.equal(r.byRun[RUN][0].rule, 'trailer');
});

test('trailer with a non-run-id value is ignored', () => {
  assert.deepEqual(only(link([pr({ trailers: [{ agentRun: 'nope' }] })])), []);
});

test('branch rule: agent/run-<id> and -t<n>, invalid ids rejected', () => {
  for (const ref of [`agent/run-${RUN}`, `agent/run-${RUN}-t3`]) {
    const l = only(link([pr({ headRef: ref })]));
    assert.equal(l.length, 1);
    assert.deepEqual([l[0].rule, l[0].strength, l[0].runId, l[0].sessionId], ['branch', 9, RUN, null]);
  }
  assert.deepEqual(only(link([pr({ headRef: 'agent/run-garbage' })])), []);
});

test('journal_url: run_ended.prUrl and delegation_done.prUrls', () => {
  const a = link([pr()], { journals: [[RUN, [{ kind: 'run_ended', ts: '2026-12-18T10:00:00Z', prUrl: URL5 }]]] });
  assert.deepEqual([only(a)[0].rule, only(a)[0].strength, only(a)[0].runId], ['journal_url', 8, RUN]);
  assert.equal(only(a)[0].ts, Date.parse('2026-12-18T10:00:00Z'));
  const b = link([pr()], { journals: [[RUN2, [{ kind: 'delegation_done', sessionId: SID, prUrls: [URL5] }]]] });
  assert.deepEqual(only(b).map((l) => [l.sessionId, l.runId, l.rule]).sort(), [[null, RUN2, 'journal_url'], [SID, RUN2, 'journal_url']].sort());
});

test('prompt_url and prompt_ref', () => {
  const u = link([pr()], { events: [ev('prompt', { prompt: `review ${URL5}/files please` })] });
  assert.deepEqual([only(u)[0].rule, only(u)[0].strength, only(u)[0].sessionId], ['prompt_url', 7, SID]);
  const r = link([pr()], { events: [ev('prompt', { prompt: 'look at Example/DEMO-app#5 now' })] });
  assert.deepEqual([only(r)[0].rule, only(r)[0].strength], ['prompt_ref', 6]);
  assert.deepEqual(only(link([pr()], { events: [ev('prompt', { prompt: 'example/demo-app#55' })] })), []);
});

test('pr_create: tool.post with pr_create and the url; agent id kept', () => {
  const e = ev('tool.post', { agentId: 'ag9', pr_create: true, pr_urls: [URL5 + '/'] });
  const l = only(link([pr()], { events: [e] }));
  assert.deepEqual([l[0].rule, l[0].strength, l[0].sessionId, l[0].agentId], ['pr_create', 5, SID, 'ag9']);
  assert.deepEqual(only(link([pr()], { events: [ev('tool.post', { pr_create: false, pr_urls: [URL5] })] })), []);
});

test('gh_command forms: url, number + --repo / -R, bare number in matching cwd', () => {
  const rule = (command, cwd = '/work/other') => only(link([pr()], { events: [ev('tool.pre', { command, cwd })] }))[0]?.rule ?? null;
  assert.equal(rule(`gh pr view ${URL5}`), 'gh_command');
  assert.equal(rule('gh pr view 5 --repo example/demo-app'), 'gh_command');
  assert.equal(rule('gh pr checks 5 -R Example/Demo-App'), 'gh_command');
  assert.equal(rule('gh pr comment 5 --repo=example/demo-app -b hi'), 'gh_command');
  assert.equal(rule('gh pr diff 5', '/work/Demo-App'), 'gh_command');
  assert.equal(rule('gh pr diff 5'), null); // wrong cwd
  assert.equal(rule('gh pr diff 5 --repo example/other'), null);
  assert.equal(rule('gh pr diff 55 --repo example/demo-app'), null);
  assert.equal(rule('echo 5 --repo example/demo-app'), null); // not a gh pr command
  const l = only(link([pr()], { events: [ev('tool.pre', { agentId: 'ag2', command: `gh pr view ${URL5}` })] }))[0];
  assert.deepEqual([l.strength, l.agentId], [4, 'ag2']);
});

test('git_push names the head branch as a whole word', () => {
  const push = (command) => only(link([pr()], { events: [ev('tool.pre', { command, git_push: true })] }))[0]?.rule ?? null;
  assert.equal(push('git push -u origin feature/settings-page'), 'git_push');
  assert.equal(push('git push origin HEAD:feature/settings-page'), 'git_push');
  assert.equal(push('git push origin feature/settings-page-2'), null);
  assert.equal(push('git push origin xfeature/settings-page'), null);
  const noFlag = only(link([pr()], { events: [ev('tool.pre', { command: 'echo feature/settings-page', git_push: false })] }));
  assert.deepEqual(noFlag, []);
});

test('agent_description: url, owner/repo#n, #n only with matching cwd', () => {
  const d = (description, cwd) => only(link([pr()], { events: [ev('tool.pre', { tool_name: 'Agent', description, cwd })] }))[0]?.rule ?? null;
  assert.equal(d(`Review ${URL5}`), 'agent_description');
  assert.equal(d('Fix example/demo-app#5'), 'agent_description');
  assert.equal(d('Review PR #5', '/work/demo-app'), 'agent_description');
  assert.equal(d('Review PR #5', '/work/other'), null);
  assert.equal(d('Review PR #55', '/work/demo-app'), null);
  assert.equal(only(link([pr()], { events: [ev('tool.pre', { tool_name: 'Bash', description: URL5 })] })).length, 0);
});

test('worktree: session cwd (slash or dash form) and run_started worktree/branch; short refs skipped', () => {
  const w = (cwd, headRef = 'feature/settings-page') => only(link([pr({ headRef })], { work: workOf(session({ cwd })) }))[0] ?? null;
  assert.equal(w('/work/wt/demo-app-feature-settings-page').rule, 'worktree');
  assert.equal(w('/work/wt/feature/settings-page').strength, 1);
  assert.equal(w('/work/wt/main-thing', 'main'), null);
  assert.equal(w('/work/wt/fix-x-thing', 'fix-x'), null);
  const j = link([pr()], { journals: [[RUN, [{ kind: 'run_started', worktree: '/w/feature-settings-page', branch: 'x' }]]] });
  assert.deepEqual([only(j)[0].rule, only(j)[0].runId, only(j)[0].sessionId], ['worktree', RUN, null]);
  const b = link([pr()], { journals: [[RUN, [{ kind: 'run_started', branch: 'feature/settings-page' }]]] });
  assert.equal(only(b)[0].rule, 'worktree');
});

test('stronger rule beats weaker for the same session; sorted strongest then newest', () => {
  const events = [
    ev('tool.pre', { command: `gh pr view ${URL5}`, ts: '2026-12-18T11:30:00Z' }),
    ev('prompt', { prompt: `see ${URL5}`, ts: '2026-12-18T10:00:00Z' }),
    ev('prompt', { prompt: `again ${URL5}`, ts: '2026-12-18T10:30:00Z' }),
    ev('tool.pre', { command: `gh pr view ${URL5}`, sessionId: SID2, ts: '2026-12-18T11:45:00Z' }),
    ev('tool.pre', { command: `gh pr view ${URL5}`, sessionId: 'sess-3', ts: '2026-12-18T11:50:00Z' }),
    ev('prompt', { prompt: `x ${URL5}`, sessionId: 'sess-3', ts: '2026-12-18T09:00:00Z' }),
  ];
  const l = only(link([pr()], { events }));
  assert.equal(l.length, 3);
  assert.deepEqual(l.map((x) => [x.sessionId, x.rule]), [[SID, 'prompt_url'], ['sess-3', 'prompt_url'], [SID2, 'gh_command']]);
  assert.equal(l[0].ts, Date.parse('2026-12-18T10:30:00Z'));
  assert.deepEqual(r2(events).bySession[SID], [{ key: 'github.com/example/demo-app#5', rule: 'prompt_url', strength: 7 }]);
});
const r2 = (events) => link([pr()], { events });

test('run link spreads: strongest of run rule and session rule is kept per pair', () => {
  const r = link([pr({ headRef: `agent/run-${RUN}` })], {
    work: workOf(session({ runIds: [RUN] })),
    events: [ev('prompt', { prompt: URL5 })],
  });
  const l = only(r);
  assert.deepEqual(l.map((x) => [x.sessionId, x.runId, x.rule]), [[null, RUN, 'branch'], [SID, RUN, 'branch'], [SID, null, 'prompt_url']]);
  assert.deepEqual(r.bySession[SID], [{ key: 'github.com/example/demo-app#5', rule: 'branch', strength: 9 }]);
});

test('URL normalization: case, trailing slash, #fragment, /files', () => {
  for (const u of ['https://github.com/example/demo-app/pull/5/', 'https://github.com/EXAMPLE/demo-app/pull/5#issuecomment-1', 'https://github.com/example/demo-app/pull/5/files']) {
    const l = only(link([pr()], { events: [ev('prompt', { prompt: `go ${u}` })] }));
    assert.equal(l[0]?.rule, 'prompt_url', u);
  }
  assert.deepEqual(only(link([pr()], { events: [ev('prompt', { prompt: 'https://github.com/example/demo-app/pull/50' })] })), []);
});

test('every PR gets an entry, even with no links', () => {
  const r = link([pr(), pr({ key: 'github.com/example/demo-app#6', number: 6, url: URL5.replace('5', '6') })]);
  assert.deepEqual(Object.keys(r.byPr).sort(), ['github.com/example/demo-app#5', 'github.com/example/demo-app#6']);
});

test('garbage input does not throw', () => {
  for (const bad of [undefined, null, 5, 'x', [], {}, [null, 1, 'a', {}]]) {
    assert.doesNotThrow(() => linkPrs(bad, { work: bad, journals: bad, events: bad, now: bad }));
    assert.doesNotThrow(() => linkPrs([pr()], { work: bad, journals: bad, events: bad, now: bad }));
    assert.doesNotThrow(() => linkedPrUrls({ work: bad, journals: bad, events: bad, now: bad }));
    assert.doesNotThrow(() => recentFleetSession(bad, bad, bad));
  }
  assert.doesNotThrow(() => linkPrs(undefined));
  assert.doesNotThrow(() =>
    link([pr()], { journals: [['bad', null], [RUN, [null, 1, { kind: 'run_ended', prUrl: 5 }]]], events: [null, { data: null }, ev('prompt', { prompt: 5 })] }),
  );
});

test('linkedPrUrls: sources, uniqueness, window edges', () => {
  const day = 86400000;
  const iso = (t) => new Date(t).toISOString();
  const u = (n) => `https://github.com/o/r/pull/${n}`;
  const journals = [[RUN, [
    { kind: 'run_ended', ts: iso(NOW - 2 * day), prUrl: u(1) },
    { kind: 'delegation_done', ts: iso(NOW - 7 * day), prUrls: [u(2)] }, // exactly at the edge: in
    { kind: 'delegation_done', ts: iso(NOW - 7 * day - 1), prUrls: [u(3)] }, // 1 ms older: out
  ]]];
  const events = [
    ev('tool.post', { ts: iso(NOW - day), git_push: true, pr_urls: [u(4)] }),
    ev('prompt', { ts: iso(NOW - 3 * day), prompt: `see ${u(5)}/files and https://example.com/a/b/pull/9 ${u(5)}` }),
    ev('stop', { ts: iso(NOW - 1000), pr_urls: [u(6)] }),
  ];
  const urls = linkedPrUrls({ journals, events, now: NOW });
  assert.deepEqual(urls, [u(6), u(4), u(1), u(5), u(2)]);
  assert.deepEqual(linkedPrUrls({ journals, events, now: NOW, days: 1 }), [u(6), u(4)]);
  assert.deepEqual(linkedPrUrls({ journals, events, now: NOW, days: 0 }), []);
});

test('recentFleetSession: live vs too old vs wrong type', () => {
  const agent = (type, o = {}) => ({ id: 'a', type, lastTs: NOW, ...o });
  const links = [{ sessionId: SID }, { sessionId: SID2 }, { sessionId: null, runId: RUN }, { sessionId: 'missing' }];
  const min = 60000;
  const fresh = session({ id: SID, lastTs: NOW - 14 * min, agents: [agent('agent-fleet:reviewer')] });
  const get = (...ss) => recentFleetSession(links, workOf(...ss), { now: NOW });

  assert.deepEqual(get(fresh), { sessionId: SID, hostSessionId: 'host-1', agentType: 'agent-fleet:reviewer', lastTs: NOW - 14 * min });
  assert.equal(get(session({ id: SID, lastTs: NOW - 15 * min, agents: [agent('agent-fleet:builder')] })).agentType, 'agent-fleet:builder'); // edge in
  assert.equal(get(session({ id: SID, lastTs: NOW - 15 * min - 1, agents: [agent('agent-fleet:builder')] })), null);
  assert.equal(get(session({ id: SID, lastTs: NOW - 99 * min, live: true, agents: [agent('agent-fleet:builder')] })).sessionId, SID);
  assert.equal(get(session({ id: SID, agents: [agent('agent-fleet:general')] })), null);
  assert.equal(get(session({ id: SID, agents: [agent('other-plugin:builder')] })), null);
  assert.equal(get(session({ id: SID, agents: [] })), null);
  assert.equal(get(session({ id: 'unlinked', agents: [agent('agent-fleet:builder')] })), null);
  const newer = session({ id: SID2, lastTs: NOW - 1 * min, hostSessionId: null, agents: [agent('agent-fleet:builder')] });
  assert.equal(get(fresh, newer).sessionId, SID2);
  assert.equal(recentFleetSession(links, workOf(fresh), { now: NOW, types: ['agent-fleet:builder'] }), null);
  assert.equal(recentFleetSession([], workOf(fresh), { now: NOW }), null);
});
