import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';
import { normalize, TYPES, LIMITS, eventPrUrls } from '../lib/normalize.mjs';

const DIR = join(ROOT, 'test', 'fixtures', 'hook-inputs');
const fx = (name) => JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8'));
const NOW = Date.parse('2026-12-17T18:30:00Z');
const run = (event, payload) => normalize({ source: 'claude', event, payload }, { now: NOW });
const ev = (name) => {
  const p = fx(name);
  return run(p.hook_event_name, p);
};
const bash = (command, extra = {}) =>
  run('PostToolUse', { session_id: 's', tool_name: 'Bash', tool_input: { command }, ...extra });

test('every fixture normalizes to the right type and common fields', () => {
  const expected = {
    SessionStart: TYPES.SESSION_START,
    SessionEnd: TYPES.SESSION_END,
    UserPromptSubmit: TYPES.PROMPT,
    Stop: TYPES.STOP,
    SubagentStart: TYPES.AGENT_START,
    SubagentStop: TYPES.AGENT_STOP,
    'PreToolUse-Bash': TYPES.TOOL_PRE,
    'PreToolUse-Agent': TYPES.TOOL_PRE,
    'PostToolUse-Bash': TYPES.TOOL_POST,
    'PostToolUse-Edit': TYPES.TOOL_POST,
    PostToolUseFailure: TYPES.TOOL_FAIL,
    Notification: TYPES.NOTIFY,
  };
  const files = readdirSync(DIR).map((f) => f.replace(/\.json$/, '')).sort();
  assert.deepEqual(files, Object.keys(expected).sort());
  for (const [name, type] of Object.entries(expected)) {
    const e = ev(name);
    assert.equal(e.type, type, name);
    assert.equal(e.sessionId, 'sess-aaaa1111');
    assert.equal(e.cwd, '/work/demo');
    assert.equal(e.hostSessionId, 'local_11111111-2222-3333-4444-555555555555');
    assert.equal(e.ts, '2026-12-17T18:30:00.000Z');
    assert.deepEqual(Object.keys(e), ['ts', 'type', 'sessionId', 'agentId', 'parentId', 'agentType', 'model', 'cwd', 'hostSessionId', 'data']);
  }
});

test('type constants are frozen', () => {
  assert.ok(Object.isFrozen(TYPES));
  assert.throws(() => {
    'use strict';
    TYPES.X = 1;
  });
});

test('session start carries the model; agent ids come from the hook input', () => {
  assert.equal(ev('SessionStart').model, 'claude-opus-5-5');
  const s = ev('SubagentStop');
  assert.equal(s.agentId, 'agent-a1b2c3');
  assert.equal(s.agentType, 'agent-fleet:builder');
  assert.match(s.data.agent_transcript_path, /agent-a1b2c3\.jsonl$/);
  assert.match(s.data.transcript_path, /sess-aaaa1111\.jsonl$/);
  assert.equal(s.data.last_assistant_message, 'Done: T1 implemented, tests pass.');
  assert.equal(ev('Stop').agentId, null);
});

test('parent_session becomes parentId; payload timestamp wins over now', () => {
  const e = run('Stop', { session_id: 'c', parent_session: 'p', timestamp: '2026-01-02T03:04:05Z' });
  assert.equal(e.parentId, 'p');
  assert.equal(e.ts, '2026-01-02T03:04:05.000Z');
  assert.equal(normalize({ event: 'Stop', payload: {} }, { now: () => NOW }).ts, '2026-12-17T18:30:00.000Z');
  assert.match(normalize({ event: 'Stop', payload: {} }).ts, /^\d{4}-\d\d-\d\dT/);
});

test('prompt is cut to 300 chars with a marker and run_id is found', () => {
  const e = run('UserPromptSubmit', { prompt: 'x'.repeat(1000) });
  assert.equal(e.data.prompt.length, LIMITS.prompt);
  assert.ok(e.data.prompt.endsWith('…'));
  assert.equal(run('UserPromptSubmit', { prompt: 'short' }).data.prompt, 'short');
  assert.equal(ev('UserPromptSubmit').data.run_id, '20261217-1830-fix-login');
});

test('last_assistant_message 500 and command 500', () => {
  const e = run('Stop', { last_assistant_message: 'y'.repeat(900) });
  assert.equal(e.data.last_assistant_message.length, 500);
  const c = bash('echo ' + 'z'.repeat(900));
  assert.equal(c.data.command.length, 500);
  assert.ok(c.data.command.endsWith('…'));
});

test('Agent call facts: description, subagent_type, run_id', () => {
  const d = ev('PreToolUse-Agent').data;
  assert.equal(d.tool_name, 'Agent');
  assert.equal(d.tool_use_id, 'toolu_agent01');
  assert.equal(d.description, 'W1 T1: login redirect');
  assert.equal(d.subagent_type, 'agent-fleet:builder');
  assert.equal(d.run_id, '20261217-1830-fix-login');
  assert.equal(ev('PreToolUse-Bash').data.subagent_type, null);
});

test('Agent call background flag comes from run_in_background', () => {
  const p = (extra) => ({ session_id: 's', tool_name: 'Agent', tool_use_id: 't', tool_input: { description: 'd', ...extra } });
  assert.equal(run('PreToolUse', p({ run_in_background: true })).data.background, true);
  assert.equal(run('PreToolUse', p({})).data.background, false);
  assert.equal(run('PostToolUse', { ...p({}), tool_response: { isAsync: true, status: 'async_launched' } }).data.background, true);
  assert.equal(ev('PreToolUse-Bash').data.background, null);
});

test('file_path from file_path and notebook_path', () => {
  assert.equal(ev('PostToolUse-Edit').data.file_path, '/work/demo/src/login.ts');
  const nb = run('PreToolUse', { tool_name: 'NotebookEdit', tool_input: { notebook_path: '/work/a.ipynb' } });
  assert.equal(nb.data.file_path, '/work/a.ipynb');
});

test('pr_create and git_push are computed from the full command before truncation', () => {
  const long = 'echo ' + 'a'.repeat(600) + ' && gh pr create --fill';
  const c = bash(long);
  assert.equal(c.data.pr_create, true);
  assert.ok(!c.data.command.includes('gh pr create'));
  assert.equal(bash('git push origin agent/run-x').data.git_push, true);
  assert.equal(bash('git -C /w push -u origin x').data.git_push, true);
  assert.equal(bash('cd /w && git push').data.git_push, true);
  assert.equal(bash('git pull').data.git_push, false);
  assert.equal(bash('echo "gh pr create"').data.pr_create, false);
  assert.equal(bash('gh pr view 3').data.pr_create, false);
  assert.equal(ev('PreToolUse-Bash').data.pr_create, true);
  assert.equal(run('Stop', {}).data.git_push, false);
});

test('pr_urls: found in tool output, last message, prompt; deduped; capped at 10', () => {
  assert.deepEqual(ev('PostToolUse-Bash').data.pr_urls, ['https://github.com/example-org/demo/pull/42']);
  assert.deepEqual(ev('Stop').data.pr_urls, ['https://github.com/example-org/demo/pull/42']);
  assert.deepEqual(run('UserPromptSubmit', { prompt: 'see https://github.com/a/b/pull/7.' }).data.pr_urls, ['https://github.com/a/b/pull/7']);
  const many = Array.from({ length: 15 }, (_, i) => `https://github.com/o/r/pull/${i + 1}`);
  const e = bash('gh pr list', { tool_response: { stdout: [...many, many[0], many[0]].join('\n') } });
  assert.equal(e.data.pr_urls.length, 10);
  assert.equal(new Set(e.data.pr_urls).size, 10);
  const dup = bash('x', { tool_response: 'https://github.com/o/r/pull/1 https://github.com/o/r/pull/1' });
  assert.deepEqual(dup.data.pr_urls, ['https://github.com/o/r/pull/1']);
  assert.deepEqual(ev('PreToolUse-Bash').data.pr_urls, []);
});

test('failure facts', () => {
  const f = ev('PostToolUseFailure').data;
  assert.equal(f.failed, true);
  assert.equal(f.exit_code, 1);
  assert.match(f.error, /FAIL test/);
  assert.equal(ev('PostToolUse-Bash').data.failed, false);
  assert.equal(ev('PostToolUse-Bash').data.exit_code, null);
  const nz = bash('false', { tool_response: { exit_code: 2, stdout: '' } });
  assert.equal(nz.data.failed, true);
  assert.equal(nz.data.exit_code, 2);
  assert.equal(ev('PreToolUse-Bash').data.failed, undefined);
});

test('notification facts', () => {
  const d = ev('Notification').data;
  assert.equal(d.notification_type, 'permission_prompt');
  assert.match(d.message, /permission/);
});

test('secrets are scrubbed everywhere text is kept', () => {
  const tok = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const c = bash(`GITHUB_TOKEN=${tok} gh pr create`);
  assert.ok(!JSON.stringify(c).includes(tok));
  assert.equal(c.data.pr_create, true);
  assert.ok(!JSON.stringify(run('UserPromptSubmit', { prompt: `use ${tok}` })).includes(tok));
  assert.ok(!JSON.stringify(run('Stop', { last_assistant_message: `key ${tok}` })).includes(tok));
  assert.ok(!JSON.stringify(run('Notification', { message: `pw ${tok}` })).includes(tok));
});

test('internal types pass through scrubbed and truncated', () => {
  for (const t of [TYPES.QUESTION_OPEN, TYPES.QUESTION_ANSWERED, TYPES.DECISION_RECORDED, TYPES.SESSION_MODE]) {
    const e = normalize(
      { source: 'fleet', event: t, payload: { session_id: 's9', data: { text: 'q'.repeat(900), token: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', n: 3, mode: 'plan' } } },
      { now: NOW },
    );
    assert.equal(e.type, t);
    assert.equal(e.sessionId, 's9');
    assert.equal(e.data.text.length, 500);
    assert.equal(e.data.n, 3);
    assert.equal(e.data.mode, 'plan');
    assert.ok(!JSON.stringify(e).includes('ghp_abc'));
  }
});

test('unknown events give type "unknown" with scrubbed raw payload', () => {
  const e = run('Weird', { session_id: 's', foo: 'bar' });
  assert.equal(e.type, TYPES.UNKNOWN);
  assert.equal(e.data.event, 'Weird');
  assert.equal(e.data.raw.foo, 'bar');
});

test('garbage input never throws and gives nulls', () => {
  const inputs = [undefined, null, 42, 'x', {}, { event: 'PostToolUse' }, { event: 'PreToolUse', payload: null }, { event: 'Stop', payload: 'str' },
    { event: 'PostToolUse', payload: { tool_input: 'str', tool_response: 5, session_id: 7, prompt: {}, tool_name: [] } },
    { event: 'PostToolUse', payload: { tool_response: (() => { const a = {}; a.a = a; return a; })() } }];
  for (const i of inputs) {
    const e = normalize(i, { now: NOW });
    assert.equal(typeof e.type, 'string');
    assert.equal(typeof e.ts, 'string');
    assert.equal(e.sessionId, null);
    assert.equal(typeof e.data, 'object');
  }
  assert.equal(normalize(undefined, { now: NOW }).type, TYPES.UNKNOWN);
  assert.doesNotThrow(() => normalize({ event: 'Stop', payload: { timestamp: 'nonsense' } }, { now: 'bad' }));
});

test('eventPrUrls: tool output counts only from PR commands and tools', () => {
  const pr_urls = ['https://github.com/o/r/pull/1'];
  const post = (d) => eventPrUrls('tool.post', { pr_urls, ...d });
  for (const command of ['grep -rn pull test', 'cat notes.md', 'echo "gh pr list"']) assert.deepEqual(post({ tool_name: 'Bash', command }), []);
  assert.deepEqual(post({ tool_name: 'Read' }), []);
  for (const command of ['gh pr view 1', 'cd x && gh pr list', 'fleet run status r', 'node bin/x; fleet ci-wait 1']) assert.deepEqual(post({ tool_name: 'Bash', command }), pr_urls);
  assert.deepEqual(post({ tool_name: 'Bash', git_push: true }), pr_urls);
  for (const tool_name of ['Agent', 'mcp__ccd_pr__get_status', 'mcp__github__create_pull_request']) assert.deepEqual(post({ tool_name }), pr_urls);
  for (const type of ['prompt', 'stop']) assert.deepEqual(eventPrUrls(type, { pr_urls }), pr_urls);
});

