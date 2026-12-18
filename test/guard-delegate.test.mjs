import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, runHook, tempHome, tempRepo } from './helpers.mjs';

const GUARD = join(ROOT, 'hooks', 'scripts', 'guard-delegate.mjs');
const ROUTE = join(ROOT, 'hooks', 'scripts', 'route.mjs');
const ON = { FLEET_GUARD: 'on' };

let home;
let repo;
let outside;

before(() => {
  home = tempHome();
  repo = tempRepo();
  outside = mkdtempSync(join(tmpdir(), 'fleet-outside-'));
});
after(() => {
  home.cleanup();
  rmSync(repo, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const env = (extra = {}) => ({ FLEET_HOME: home.dir, ...extra });
const edit = (file, extra = {}) => ({
  session_id: 's1',
  cwd: repo,
  tool_name: 'Edit',
  tool_input: { file_path: file },
  ...extra,
});
const bash = (command, extra = {}) => ({
  session_id: 's1',
  cwd: repo,
  tool_name: 'Bash',
  tool_input: { command },
  ...extra,
});
const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny';

test('off by default: allows everything', async () => {
  const e = env({ FLEET_GUARD: '' });
  for (const input of [edit(join(repo, 'a.ts')), bash('git commit -m x'), bash('git push')]) {
    const r = await runHook(GUARD, input, e);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
  }
});

test('on: denies a code edit inside a git repo, with guidance', async () => {
  const r = await runHook(GUARD, edit(join(repo, 'a.ts')), env(ON));
  assert.ok(denied(r));
  assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /# direct/);
  assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /agent/);
  for (const tool of ['Write', 'MultiEdit']) {
    assert.ok(denied(await runHook(GUARD, edit(join(repo, 'src/b.js'), { tool_name: tool }), env(ON))));
  }
  const nb = { session_id: 's1', cwd: repo, tool_name: 'NotebookEdit', tool_input: { notebook_path: join(repo, 'n.ipynb') } };
  assert.ok(denied(await runHook(GUARD, nb, env(ON))));
});

test('on: denies git commit and push in any position', async () => {
  for (const c of ['git commit -m x', 'echo hi && git push', 'git -C . commit', 'FOO=1 git commit -m x', 'ls; (git push)', 'cat x | git commit -F -']) {
    assert.ok(denied(await runHook(GUARD, bash(c), env(ON))), c);
  }
});

test('on: allows other git and shell commands', async () => {
  for (const c of ['git status', 'git log --oneline', 'echo "git commit"', 'npm test']) {
    const r = await runHook(GUARD, bash(c), env(ON));
    assert.equal(r.stdout, '', c);
  }
});

test('on: allows docs, files outside a repo, ~/.claude and FLEET_HOME', async () => {
  for (const f of [join(repo, 'notes.md'), join(repo, 'x.txt'), join(outside, 'a.ts'), join(home.dir, 'a.ts'), join(process.env.HOME, '.claude', 'x.json')]) {
    const r = await runHook(GUARD, edit(f), env(ON));
    assert.equal(r.stdout, '', f);
  }
});

test('on: allows a call carrying agent_id', async () => {
  const a = await runHook(GUARD, edit(join(repo, 'a.ts'), { agent_id: 'x', agent_type: 'agent-fleet:implementor' }), env(ON));
  const b = await runHook(GUARD, bash('git commit -m x', { agent_id: 'x' }), env(ON));
  assert.equal(a.stdout, '');
  assert.equal(b.stdout, '');
});

test('"# direct" prompt allows the session until Stop', async () => {
  const sid = 'sess-direct_1';
  const flag = join(home.dir, 'direct', sid);
  const e = env(ON);
  await runHook(ROUTE, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: 'hello' }, e);
  assert.equal(existsSync(flag), false);
  await runHook(ROUTE, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: '# direct fix it' }, e);
  assert.equal(existsSync(flag), true);
  assert.equal((await runHook(GUARD, edit(join(repo, 'a.ts'), { session_id: sid }), e)).stdout, '');
  const stop = await runHook(ROUTE, { session_id: sid, hook_event_name: 'Stop' }, e);
  assert.equal(stop.stdout, '');
  assert.equal(existsSync(flag), false);
  assert.ok(denied(await runHook(GUARD, edit(join(repo, 'a.ts'), { session_id: sid }), e)));
});

test('a bad session_id writes nothing', async () => {
  for (const sid of ['../evil', 'a/b', '', 'a b']) {
    const r = await runHook(ROUTE, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: '# direct' }, env());
    assert.equal(r.stdout, '');
    assert.equal(r.code, 0);
  }
  const dir = join(home.dir, 'direct');
  assert.deepEqual(existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith('sess-')) : [], []);
  assert.equal(existsSync(join(home.dir, 'evil')), false);
});

test('garbage input fails open', async () => {
  const r = await runHook(GUARD, undefined, env(ON));
  assert.equal(r.stdout, '');
  assert.equal(r.code, 0);
});

test('hooks.json is valid and keeps the existing entries', () => {
  const h = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const cmds = (ev) => h[ev].flatMap((g) => g.hooks.map((x) => x.command)).join('\n');
  assert.match(cmds('PreToolUse'), /guard-agents\.mjs/);
  assert.match(cmds('PreToolUse'), /journal\.mjs/);
  assert.match(cmds('PreToolUse'), /guard-delegate\.mjs/);
  assert.match(cmds('PostToolUse'), /journal\.mjs/);
  assert.match(cmds('PostToolUseFailure'), /journal\.mjs/);
  assert.match(cmds('UserPromptSubmit'), /route\.mjs/);
  assert.match(cmds('Stop'), /route\.mjs/);
  assert.equal(h.PreToolUse.find((g) => /guard-delegate/.test(g.hooks[0].command)).matcher, 'Edit|Write|MultiEdit|NotebookEdit|Bash');
});

test('on: denies git writes hidden behind shell keywords, wrappers and shells', async () => {
  const cmds = [
    '{ git commit -m x; }',
    'if true; then git push; fi',
    'if git push; then :; fi',
    'for f in a; do git push; done',
    '! git push',
    'bash -lc "git push"',
    'bash -c -- "git push"',
    'eval "git commit -m x"',
    'xargs git commit',
    'find . -exec git commit \\;',
    'coproc git push',
    'env -u FOO git push',
    'sudo -u me git push',
  ];
  for (const c of cmds) assert.ok(denied(await runHook(GUARD, bash(c), env(ON))), c);
});

test('on: still allows text that only mentions git writes', async () => {
  for (const c of ['echo "git commit"', 'git log --grep commit', 'cat <<EOF\ngit push\nEOF', "cat <<'EOF' > notes.txt\nrun git push later\nEOF"]) {
    const r = await runHook(GUARD, bash(c), env(ON));
    assert.equal(r.stdout, '', c);
  }
});

test('route: only a "# direct" first line sets the flag', async () => {
  const e = env(ON);
  const cases = [
    ['sess-d1', '# direct fix it', true],
    ['sess-d2', '\n  # direct\nfix it', true],
    ['sess-d3', 'please fix\n# directions', false],
    ['sess-d4', '# directions', false],
  ];
  for (const [sid, prompt, expected] of cases) {
    await runHook(ROUTE, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt }, e);
    assert.equal(existsSync(join(home.dir, 'direct', sid)), expected, prompt);
  }
});

test('hooks run through a symlinked plugin directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-link-'));
  const link = join(dir, 'plugin');
  symlinkSync(ROOT, link);
  try {
    const g = join(link, 'hooks', 'scripts', 'guard-delegate.mjs');
    assert.ok(denied(await runHook(g, bash('git commit -m x'), env(ON))));
    const a = join(link, 'hooks', 'scripts', 'guard-agents.mjs');
    const r = await runHook(a, { tool_name: 'Bash', agent_type: 'agent-fleet:implementor', cwd: repo, tool_input: { command: 'git push' } }, env());
    assert.ok(denied(r));
    assert.equal(realpathSync(link), realpathSync(ROOT));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
