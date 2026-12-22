import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, runCli, runHook, tempHome } from './helpers.mjs';
import { appendEvent, readJournal } from '../lib/journal.mjs';
import { checkRuns, findDelegation } from '../lib/results.mjs';

const SCRIPT = join(ROOT, 'hooks', 'scripts', 'results.mjs');
const JOURNAL = join(ROOT, 'hooks', 'scripts', 'journal.mjs');
const BUILDER = 'agent-fleet:builder';
const SECRET_WORDS = 'purple-giraffe-brief';
let home;
let count = 0;

before(() => {
  home = tempHome();
});
after(() => home.cleanup());
beforeEach(() => rmSync(join(home.dir, 'results.jsonl'), { force: true }));

function newRun() {
  const id = `20260101-1200-results-${++count}`;
  mkdirSync(join(home.dir, 'runs', id), { recursive: true });
  return id;
}

const brief = (id) => `run id: ${id}\nworktree: /tmp/x\n\nBuild the ${SECRET_WORDS}.`;
const at = (seconds) => new Date(Date.now() - 600_000 + seconds * 1000).toISOString();
const soon = () => new Date(Date.now() + 60_000).toISOString();
const usage = { input_tokens: 1000, output_tokens: 2000 };

const user = (ts, content) => ({ type: 'user', timestamp: ts, message: { role: 'user', content } });
const say = (ts, id, block) => ({
  type: 'assistant',
  timestamp: ts,
  message: { id, model: 'claude-sonnet-5-6', usage, content: [block] },
});
const text = (t) => ({ type: 'text', text: t });
const handback = (message) => ({ type: 'tool_use', id: 'h', name: 'SubagentHandback', input: { message } });
const bash = { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls' } };

// Two API messages (the first on two lines), 120 s from first to last line.
const finished = (id, last = say(soon(), 'm2', text('status: done\nAll good.'))) => [
  { type: 'attachment', timestamp: at(0) },
  user(at(0), brief(id)),
  say(at(1), 'm1', text('Reading.')),
  say(at(2), 'm1', bash),
  user(at(3), [{ type: 'tool_result', tool_use_id: 'b', content: 'run id: not-this' }]),
  last,
];

// Writes a transcript and its meta file, and returns the SubagentStop input.
function stopInput(agentId, lines, { meta, type = BUILDER, message } = {}) {
  const base = join(home.dir, 'transcripts', `agent-${agentId}`);
  mkdirSync(join(home.dir, 'transcripts'), { recursive: true });
  writeFileSync(`${base}.jsonl`, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  if (meta) writeFileSync(`${base}.meta.json`, JSON.stringify(meta));
  return {
    session_id: 's1',
    cwd: '/tmp/x',
    hook_event_name: 'SubagentStop',
    agent_id: `agent-${agentId}`,
    agent_type: type,
    agent_transcript_path: `${base}.jsonl`,
    last_assistant_message: message,
  };
}

const resultLines = () => {
  const p = join(home.dir, 'results.jsonl');
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};
const done = (run) => readJournal(run).filter((e) => e.kind === 'delegation_done');

async function stop(input) {
  const r = await runHook(SCRIPT, input);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
}

const agentCall = (run, toolUseId, extra = {}) => ({
  session_id: 's1',
  cwd: '/tmp/x',
  hook_event_name: 'PreToolUse',
  tool_name: 'Agent',
  tool_use_id: toolUseId,
  tool_input: { subagent_type: BUILDER, description: 'build it', prompt: brief(run), effort: 'high', ...extra },
});
const posted = (call, response) => ({ ...call, hook_event_name: 'PostToolUse', tool_response: response });
const asyncResponse = (agentId) => ({ isAsync: true, status: 'async_launched', agentId, outputFile: '/tmp/o' });

test('a finished builder gives cost, turns, effort, minutes and check results', async () => {
  const run = newRun();
  appendEvent(run, 'delegation', { agent: BUILDER, effort: 'high', toolUseId: 'toolu_a' });
  // one commit with two checks, failing on the second; then a passing one
  for (const [command, ok] of [['lint', true], ['test', false], ['lint', true], ['test', true]]) {
    appendEvent(run, 'check', { at: 'commit', command, ok });
  }
  appendEvent(run, 'check', { at: 'pr', command: 'test', ok: true });
  await stop(stopInput('aaa', finished(run), { meta: { toolUseId: 'toolu_a', effort: 'low' } }));
  const [line] = resultLines();
  const { ts, minutes, ...rest } = line;
  assert.ok(minutes >= 10.9 && minutes <= 11.1, String(minutes));
  assert.deepEqual(rest, {
    v: 1,
    runId: run,
    agentId: 'aaa',
    agent: 'builder',
    model: 'claude-sonnet-5-6',
    effort: 'high',
    turns: 2,
    costUsd: 0.044,
    status: 'done',
    checkRuns: 2,
    passedFirstTime: false,
  });
  assert.equal(statSync(join(home.dir, 'results.jsonl')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(home.dir, 'results.jsonl'), 'utf8').includes(SECRET_WORDS));
  assert.ok(!readFileSync(join(home.dir, 'results.jsonl'), 'utf8').includes('All good'));
});

test('unknown fields are null, and effort falls back to the meta file', async () => {
  const run = newRun();
  await stop(stopInput('bbb', finished(run, say(soon(), 'm2', text('Stopped.'))), { meta: { effort: 'low' } }));
  const [line] = resultLines();
  assert.equal(line.effort, 'low');
  assert.equal(line.status, null);
  assert.equal(line.checkRuns, null);
  assert.equal(line.passedFirstTime, null);
});

test('a background launch without run_in_background gets one delegation_done at the stop', async () => {
  const run = newRun();
  const call = agentCall(run, 'toolu_bg');
  await runHook(JOURNAL, call);
  await runHook(JOURNAL, posted(call, asyncResponse('ccc')));
  assert.equal(done(run).length, 0);
  const report = 'status: plan-ready\nSee https://github.com/o/r/pull/1';
  const input = stopInput('ccc', finished(run, say(soon(), 'm2', handback(report))), {
    message: 'Handed back.',
  });
  await stop(input);
  await stop(input); // the same stop again says nothing new
  const events = done(run);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'plan-ready');
  assert.equal(events[0].result, report);
  assert.equal(events[0].agentId, 'ccc');
  assert.equal(events[0].toolUseId, 'toolu_bg');
  assert.equal(events[0].sessionId, 's1');
  assert.deepEqual(events[0].prUrls, ['https://github.com/o/r/pull/1']);
  assert.equal(events[0].causedBy, readJournal(run).find((e) => e.kind === 'delegation').seq);
  // found by agent id: there is no meta file
  assert.equal(resultLines()[0].effort, 'high');
  assert.equal(resultLines()[0].status, 'plan-ready');
});

test('a resumed helper adds a new delegation_done and counts once in the summary', async () => {
  const run = newRun();
  const call = agentCall(run, 'toolu_res');
  await runHook(JOURNAL, call);
  await runHook(JOURNAL, posted(call, asyncResponse('ddd')));
  const first = finished(run, say(at(4), 'm2', handback('status: plan-ready\n' + 'x'.repeat(3000))));
  await stop(stopInput('ddd', first));
  const resumed = [...first, user(at(60), 'Go on.'), say(soon(), 'm3', text('status: done'))];
  await stop(stopInput('ddd', resumed, { message: 'status: done' }));
  assert.deepEqual(done(run).map((e) => e.status), ['plan-ready', 'done']);
  assert.deepEqual(resultLines().map((l) => [l.turns, l.status]), [[2, 'plan-ready'], [3, 'done']]);
  const out = await runCli(['results']);
  assert.equal(out.code, 0);
  assert.match(out.stdout, /^builder +claude-sonnet-5-6 +high +1 /m);
});

test('a foreground helper gets exactly one delegation_done, and another only after a resume', async () => {
  const run = newRun();
  const call = agentCall(run, 'toolu_fg');
  await runHook(JOURNAL, call);
  const lines = finished(run);
  const input = stopInput('eee', lines, { meta: { toolUseId: 'toolu_fg' } });
  await stop(input); // before PostToolUse
  assert.equal(done(run).length, 0);
  await runHook(JOURNAL, posted(call, { agentId: 'eee', content: [text('status: done\nAll good.')] }));
  assert.equal(done(run).length, 1);
  await stop(input);
  assert.equal(done(run).length, 1);
  const resumed = [...lines, user(soon(), 'One more.'), say(soon(), 'm3', text('status: failed'))];
  await stop(stopInput('eee', resumed, { meta: { toolUseId: 'toolu_fg' } }));
  assert.deepEqual(done(run).map((e) => e.status), ['done', 'failed']);
});

test('a foreground helper that reports through SubagentHandback keeps its status and report', async () => {
  const run = newRun();
  const call = agentCall(run, 'toolu_hb');
  await runHook(JOURNAL, call);
  await runHook(JOURNAL, posted(call, {
    status: 'completed',
    agentId: 'hb1',
    handbackReport: { text: 'status: escalate\nreason: decision' },
    content: [text("This agent's report was delivered to you as a message.")],
  }));
  assert.deepEqual(done(run).map((e) => [e.status, e.result]), [['escalate', 'status: escalate\nreason: decision']]);
});

test('nothing is written without a run id, for another plugin, or from a broken transcript', async () => {
  const run = newRun();
  const noRun = [user(at(0), 'Just look.'), say(at(1), 'm1', text('status: done')), user(at(2), brief(run))];
  await stop(stopInput('f1', noRun));
  await stop(stopInput('f2', finished(run), { type: 'other-plugin:builder' }));
  await stop(stopInput('f3', ['{torn', 'not json', '42', 'null']));
  await stop(stopInput('f4', [user(at(0), brief(run))]));
  await stop({ ...stopInput('f5', []), agent_transcript_path: join(home.dir, 'missing.jsonl') });
  await stop('not an object');
  assert.equal(existsSync(join(home.dir, 'results.jsonl')), false);
});

test('a torn line is skipped, and reminders before the brief are ignored', async () => {
  const run = newRun();
  const reminder = '<system-reminder id="a1">\nrun id: 20260101-1200-other\n</system-reminder id="a1">';
  await stop(stopInput('ggg', [user(at(0), reminder), ...finished(run), '{"type":"assi']));
  assert.equal(resultLines()[0].runId, run);
});

test('the delegation is matched by name only when one call has no agent id', () => {
  const call = (toolUseId) => ({ kind: 'delegation', agent: BUILDER, toolUseId });
  const taken = { kind: 'agent_launched', toolUseId: 't1', agentId: 'x' };
  const who = { agentId: 'y', agent: BUILDER };
  assert.equal(findDelegation([call('t1'), taken, call('t2')], who).toolUseId, 't2');
  assert.equal(findDelegation([call('t1'), call('t2')], who), null);
  assert.equal(findDelegation([call('t1'), taken, call('t2')], { agentId: 'x', agent: BUILDER }).toolUseId, 't1');
});

test('check runs: one commit is one run, and only checks inside the window count', () => {
  const check = (command, ok, ts = '2026-01-01T00:00:10Z', stage = 'commit') => ({ kind: 'check', at: stage, command, ok, ts });
  const from = Date.parse('2026-01-01T00:00:00Z');
  const to = from + 60_000;
  const commit = { kind: 'step', step: 'commit' };
  assert.deepEqual(checkRuns([check('a', true), check('b', true), commit, check('c', true)], from, to), {
    checkRuns: 2,
    passedFirstTime: true,
  });
  assert.equal(checkRuns([check('a', true), check('a', true)], from, to).checkRuns, 2);
  assert.equal(checkRuns([check('a', false, '2026-01-02T00:00:00Z')], from, to).checkRuns, null);
});

test('fleet results: medians, shares, unknowns, age and broken lines', async () => {
  const log = join(home.dir, 'results.jsonl');
  const empty = await runCli(['results']);
  assert.equal(empty.code, 0);
  assert.equal(empty.stdout, 'no results in the last 30 days\n');
  writeFileSync(log, '');
  assert.equal((await runCli(['results'])).stdout, 'no results in the last 30 days\n');

  const row = (agentId, extra) =>
    JSON.stringify({ v: 1, ts: new Date().toISOString(), agentId, agent: 'builder', model: 'm', effort: 'low', ...extra }) + '\n';
  appendFileSync(log, row('1', { costUsd: 0.1, minutes: 2, passedFirstTime: true }));
  appendFileSync(log, 'broken\nnull\n');
  appendFileSync(log, row('2', { costUsd: 0.3, minutes: 4, passedFirstTime: false }));
  appendFileSync(log, row('3', { costUsd: null, minutes: null, passedFirstTime: null }));
  appendFileSync(log, row('4', { agent: 'scout', effort: null }));
  appendFileSync(log, row('5', { ts: '2020-01-01T00:00:00Z' }));
  const out = await runCli(['results', '--days', '7']);
  assert.equal(out.code, 0);
  const rows = out.stdout.trim().split('\n').map((l) => l.split(/ {2,}/));
  assert.deepEqual(rows.slice(1), [
    ['builder', 'm', 'low', '3', '50% (1/2)', '$0.20', '3.0'],
    ['scout', 'm', '-', '1', '-', '-', '-'],
  ]);
  assert.equal((await runCli(['results', '--days', 'x'])).code, 1);
  assert.equal((await runCli(['results', '--help'])).code, 0);
});

test('hooks.json runs the results hook on SubagentStop', () => {
  const { hooks } = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
  assert.ok(hooks.SubagentStop.some((e) => e.hooks[0].command.includes('scripts/results.mjs')));
});
