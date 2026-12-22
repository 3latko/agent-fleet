import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, existsSync, mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, runHook, runCli, tempHome, tempRepo } from './helpers.mjs';
import { readJournal } from '../lib/journal.mjs';

const SCRIPT = join(ROOT, 'hooks', 'scripts', 'journal.mjs');
const RUN = '20261217-1830-fix-login';
const REVIEWER = 'agent-fleet:pr-reviewer';
let home;

before(() => {
  home = tempHome();
  mkdirSync(join(home.dir, 'runs', RUN), { recursive: true });
});
after(() => home.cleanup());

const brief = (id = RUN) => `run id: ${id}\nrun dir: ~/.agent-fleet/runs/${id}\nrepo: /tmp/x\n\nReview it.`;
const pre = (id, prompt) => ({
  session_id: 's1',
  cwd: '/tmp/x',
  hook_event_name: 'PreToolUse',
  tool_name: 'Agent',
  tool_use_id: id,
  tool_input: { subagent_type: REVIEWER, description: 'review PR', prompt },
});
const post = (id, prompt, response, event = 'PostToolUse') => ({
  ...pre(id, prompt),
  hook_event_name: event,
  ...(event === 'PostToolUse' ? { tool_response: response } : { error: response }),
});

test('logs run_started once and a delegation per call', async () => {
  for (const id of ['toolu_1', 'toolu_2']) {
    const r = await runHook(SCRIPT, pre(id, brief()));
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
  }
  const ev = readJournal(RUN);
  assert.equal(ev.filter((e) => e.kind === 'run_started').length, 1);
  const d = ev.filter((e) => e.kind === 'delegation');
  assert.deepEqual(d.map((e) => e.toolUseId), ['toolu_1', 'toolu_2']);
  assert.equal(d[0].agent, REVIEWER);
  assert.equal(d[0].description, 'review PR');
  assert.match(d[0].brief, /^run id:/);
});

test('a delegation records the model and effort of the call, when set', async () => {
  const input = pre('toolu_effort', brief());
  Object.assign(input.tool_input, { model: 'opus', effort: 'high' });
  await runHook(SCRIPT, input);
  const ev = readJournal(RUN);
  const d = ev.find((e) => e.toolUseId === 'toolu_effort');
  assert.equal(d.model, 'opus');
  assert.equal(d.effort, 'high');
  assert.ok(!('effort' in ev.find((e) => e.toolUseId === 'toolu_1')));
});

test('long briefs become files', async () => {
  await runHook(SCRIPT, pre('toolu_long', brief() + '\n' + 'x'.repeat(3000)));
  const d = readJournal(RUN).find((e) => e.toolUseId === 'toolu_long');
  assert.equal(d.brief, undefined);
  assert.ok(existsSync(d.briefFile));
});

test('delegation_done matches by tool_use_id and collects PR URLs', async () => {
  const text = 'status: done\nOpened https://github.com/o/r/pull/12 and https://github.com/o/r/pull/12 and https://github.com/o/r/pull/13';
  const r = await runHook(SCRIPT, post('toolu_2', brief(), { content: [{ type: 'text', text }] }));
  assert.equal(r.stdout, '');
  const ev = readJournal(RUN);
  const done = ev.filter((e) => e.kind === 'delegation_done');
  assert.equal(done.length, 1);
  assert.equal(done[0].toolUseId, 'toolu_2');
  assert.equal(done[0].status, 'done');
  assert.deepEqual(done[0].prUrls, ['https://github.com/o/r/pull/12', 'https://github.com/o/r/pull/13']);
  assert.equal(done[0].causedBy, ev.find((e) => e.kind === 'delegation' && e.toolUseId === 'toolu_2').seq);
  await runHook(SCRIPT, post('toolu_2', brief(), text));
  assert.equal(readJournal(RUN).filter((e) => e.kind === 'delegation_done').length, 1);
});

test('failure is logged as failed', async () => {
  await runHook(SCRIPT, post('toolu_1', brief(), 'boom', 'PostToolUseFailure'));
  const done = readJournal(RUN).find((e) => e.kind === 'delegation_done' && e.toolUseId === 'toolu_1');
  assert.equal(done.status, 'failed');
  assert.deepEqual(done.prUrls, []);
});

test('completion without a matching delegation writes nothing', async () => {
  const before = readJournal(RUN).length;
  await runHook(SCRIPT, post('toolu_unknown', brief(), 'status: done'));
  assert.equal(readJournal(RUN).length, before);
});

test('no run id writes nothing', async () => {
  const r = await runHook(SCRIPT, pre('toolu_9', 'just do it'));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(readJournal(RUN).some((e) => e.toolUseId === 'toolu_9'), false);
});

test('run id without a folder writes nothing', async () => {
  const ghost = '20261217-1900-ghost';
  const r = await runHook(SCRIPT, pre('toolu_8', brief(ghost)));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(existsSync(join(home.dir, 'runs', ghost)), false);
});

test('other tools are ignored', async () => {
  const before = readJournal(RUN).length;
  await runHook(SCRIPT, { ...pre('toolu_7', brief()), tool_name: 'Bash' });
  assert.equal(readJournal(RUN).length, before);
});

test('malformed stdin exits 0 with no output', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { input: '{not json', env: { ...process.env, FLEET_HOME: home.dir } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.toString(), '');
});

test('hooks.json parses and keeps the guard entry', () => {
  const h = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.ok(h.PreToolUse.some((e) => e.matcher === 'Bash' && e.hooks[0].command.includes('guard-agents.mjs')));
  for (const ev of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
    assert.ok(h[ev].some((e) => e.matcher === 'Agent' && e.hooks[0].command.includes('journal.mjs')), ev);
  }
});

test('delegation events carry sessionId and cwd; PostToolUse takes the agent id', async () => {
  await runHook(SCRIPT, pre('toolu_ids', brief()));
  await runHook(SCRIPT, { ...post('toolu_ids', brief(), 'status: done'), tool_response: { agentId: 'a1', content: 'status: done' } });
  const ev = readJournal(RUN);
  const d = ev.find((e) => e.kind === 'delegation' && e.toolUseId === 'toolu_ids');
  const done = ev.find((e) => e.kind === 'delegation_done' && e.toolUseId === 'toolu_ids');
  assert.equal(d.sessionId, 's1');
  assert.equal(d.cwd, '/tmp/x');
  assert.equal(done.sessionId, 's1');
  assert.equal(done.cwd, '/tmp/x');
  assert.equal(done.agentId, 'a1');
});

test('background launch writes nothing at PostToolUse', async () => {
  await runHook(SCRIPT, pre('toolu_bg', brief()));
  const post1 = post('toolu_bg', brief(), 'launched');
  post1.tool_input = { ...post1.tool_input, run_in_background: true };
  await runHook(SCRIPT, post1);
  assert.equal(readJournal(RUN).some((e) => e.kind === 'delegation_done' && e.toolUseId === 'toolu_bg'), false);
});

test('an async launch without run_in_background keeps the agent id and writes no delegation_done', async () => {
  await runHook(SCRIPT, pre('toolu_async', brief()));
  const launch = post('toolu_async', brief(), { isAsync: true, status: 'async_launched', agentId: 'agent-b2' });
  await runHook(SCRIPT, launch);
  await runHook(SCRIPT, launch);
  const ev = readJournal(RUN);
  assert.equal(ev.some((e) => e.kind === 'delegation_done' && e.toolUseId === 'toolu_async'), false);
  const launched = ev.filter((e) => e.kind === 'agent_launched' && e.toolUseId === 'toolu_async');
  assert.equal(launched.length, 1);
  assert.equal(launched[0].agentId, 'b2');
  assert.equal(launched[0].causedBy, ev.find((e) => e.kind === 'delegation' && e.toolUseId === 'toolu_async').seq);
});

test('a plan-ready status is kept whole', async () => {
  await runHook(SCRIPT, pre('toolu_plan', brief()));
  await runHook(SCRIPT, post('toolu_plan', brief(), 'status: plan-ready'));
  const done = readJournal(RUN).find((e) => e.kind === 'delegation_done' && e.toolUseId === 'toolu_plan');
  assert.equal(done.status, 'plan-ready');
});

test('real flow: a run made by `fleet run new` is not started twice', async () => {
  const repo = tempRepo();
  try {
    const out = await runCli(['run', 'new', 'hook flow goal', '--repo', repo], { FLEET_HOME: home.dir });
    assert.equal(out.code, 0, out.stderr);
    const id = /(\d{8}-\d{4}-[a-z0-9-]+)/.exec(out.stdout)?.[1];
    assert.ok(id, out.stdout);
    await runHook(SCRIPT, { ...pre('toolu_real', brief(id)), cwd: repo });
    const ev = readJournal(id);
    assert.equal(ev.filter((e) => e.kind === 'run_started').length, 1);
    const d = ev.find((e) => e.kind === 'delegation');
    assert.equal(d.sessionId, 's1');
    assert.equal(d.cwd, repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('journal hook writes when run through a symlinked path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-link-'));
  const link = join(dir, 'plugin');
  symlinkSync(ROOT, link);
  try {
    await runHook(join(link, 'hooks', 'scripts', 'journal.mjs'), pre('toolu_link', brief()));
    assert.ok(readJournal(RUN).some((e) => e.toolUseId === 'toolu_link'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
