import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempHome, tempRepo, runCli } from './helpers.mjs';

let home;
let repo;
beforeEach(() => {
  home = tempHome();
  repo = realpathSync(tempRepo());
});
afterEach(() => {
  home.cleanup();
  rmSync(repo, { recursive: true, force: true });
});

const env = () => ({ FLEET_HOME: home.dir });
const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const field = (out, k) => out.split('\n').find((l) => l.startsWith(`${k}: `))?.slice(k.length + 2);

async function newRun(...extra) {
  const r = await runCli(['run', 'new', 'Fix the login redirect', '--repo', repo, ...extra], env());
  assert.equal(r.code, 0, r.stderr);
  return r;
}

test('new creates folder, branch, worktree, exclude line and journal start', async () => {
  const r = await newRun('--issue', '#7');
  const id = field(r.stdout, 'run id');
  assert.match(id, /^\d{8}-\d{4}-fix-the-login-redirect$/);
  assert.equal(field(r.stdout, 'run dir'), join(home.dir, 'runs', id));
  assert.equal(field(r.stdout, 'repo'), repo);
  assert.equal(field(r.stdout, 'worktree'), join(repo, '.worktrees', id));
  assert.equal(field(r.stdout, 'branch'), `agent/run-${id}`);
  assert.equal(field(r.stdout, 'policy'), 'defaults');
  assert.ok(existsSync(join(home.dir, 'runs', id)));
  assert.ok(existsSync(join(repo, '.worktrees', id, 'README.md')));
  assert.equal(g('rev-parse', '--verify', `agent/run-${id}`).length, 40);
  assert.ok(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n').includes('.worktrees/'));
  assert.equal(g('status', '--porcelain'), '');
  const first = JSON.parse(readFileSync(join(home.dir, 'runs', id, 'journal.jsonl'), 'utf8').split('\n')[0]);
  assert.equal(first.kind, 'run_started');
  assert.equal(first.seq, 1);
  assert.equal(first.workflow, 'ship');
  assert.equal(first.issue, '#7');
});

test('the exclude line is added once', async () => {
  await newRun();
  await runCli(['run', 'new', 'Another goal', '--repo', repo], env());
  const lines = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n');
  assert.equal(lines.filter((l) => l === '.worktrees/').length, 1);
});

test('discuss workflow is accepted; others are refused', async () => {
  const ok = await runCli(['run', 'new', 'Which db?', '--repo', repo, '--workflow', 'discuss'], env());
  assert.equal(ok.code, 0, ok.stderr);
  const bad = await runCli(['run', 'new', 'x', '--repo', repo, '--workflow', 'nope'], env());
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--workflow/);
});

test('new refuses a folder that is not a repository', async () => {
  const r = await runCli(['run', 'new', 'x', '--repo', home.dir], env());
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not a git repository/);
});

test('approve-push writes the file and journals a step', async () => {
  const id = field((await newRun()).stdout, 'run id');
  const r = await runCli(['run', 'approve-push', id], env());
  assert.equal(r.code, 0, r.stderr);
  const file = join(home.dir, 'runs', id, 'push-approved');
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, 'utf8'), '');
  const last = readFileSync(join(home.dir, 'runs', id, 'journal.jsonl'), 'utf8').trim().split('\n').pop();
  const ev = JSON.parse(last);
  assert.equal(ev.kind, 'step');
  assert.equal(ev.step, 'push');
});

test('status shows steps and pr; a missing run fails cleanly', async () => {
  const id = field((await newRun()).stdout, 'run id');
  // Old journals hold tier events; status reads past them.
  const { appendEvent } = await import('../lib/journal.mjs');
  appendEvent(id, 'tier', { tier: 2, previous: null });
  await runCli(['journal', 'step', id, 'plan', 'done'], env());
  const r = await runCli(['run', 'status', id], env());
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /tier/);
  assert.match(r.stdout, /step: plan done/);
  assert.match(r.stdout, /pr: none/);
  const missing = await runCli(['run', 'status', '20260101-0000-nothing'], env());
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no such run/);
  const junk = await runCli(['run', 'status', 'not an id'], env());
  assert.equal(junk.code, 1);
});

test('cleanup removes the worktree and the unpushed, merged branch', async () => {
  const id = field((await newRun()).stdout, 'run id');
  const wt = join(repo, '.worktrees', id);
  const r = await runCli(['run', 'cleanup', id], env());
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!existsSync(wt));
  assert.doesNotMatch(g('worktree', 'list'), /\.worktrees/);
  assert.equal(g('branch', '--list', `agent/run-${id}`), '');
});

test('cleanup --keep-branch keeps the branch', async () => {
  const id = field((await newRun()).stdout, 'run id');
  const r = await runCli(['run', 'cleanup', id, '--keep-branch'], env());
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!existsSync(join(repo, '.worktrees', id)));
  assert.match(g('branch', '--list', `agent/run-${id}`), /agent\/run-/);
});

async function runGoal(goal) {
  const r = await runCli(['run', 'new', goal, '--repo', repo], env());
  assert.equal(r.code, 0, r.stderr);
  return field(r.stdout, 'run id');
}

test('cleanup of a run does not touch a run whose name extends it, but removes its own -t2 sub-branch', async () => {
  const a = await runGoal('fix');
  const b = await runGoal('fix thing');
  const bWt = join(repo, '.worktrees', b);
  writeFileSync(join(bWt, 'scratch.txt'), 'wip');
  // a real sub-branch of run a
  const subWt = join(repo, '.worktrees', `${a}-t2`);
  g('worktree', 'add', '-b', `agent/run-${a}-t2`, subWt, 'main');
  const r = await runCli(['run', 'cleanup', a], env());
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!existsSync(join(repo, '.worktrees', a)));
  assert.ok(!existsSync(subWt));
  assert.equal(g('branch', '--list', `agent/run-${a}-t2`), '');
  assert.ok(existsSync(join(bWt, 'scratch.txt')));
  assert.match(g('branch', '--list', `agent/run-${b}`), /agent\/run-/);
});

test('cleanup keeps a worktree with uncommitted changes and its branch; --force removes both', async () => {
  const id = await runGoal('dirty work');
  const wt = join(repo, '.worktrees', id);
  writeFileSync(join(wt, 'scratch.txt'), 'wip');
  const r = await runCli(['run', 'cleanup', id], env());
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`kept worktree \\(uncommitted changes\\): ${wt}`));
  assert.ok(existsSync(join(wt, 'scratch.txt')));
  assert.match(g('branch', '--list', `agent/run-${id}`), /agent\/run-/);
  const f = await runCli(['run', 'cleanup', id, '--force'], env());
  assert.equal(f.code, 0, f.stderr);
  assert.ok(!existsSync(wt));
  assert.equal(g('branch', '--list', `agent/run-${id}`), '');
});

test('new works from inside a submodule and uses the submodule as the repository', async () => {
  const sup = realpathSync(tempRepo());
  try {
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', repo, 'sub'], {
      cwd: sup,
      stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' },
    });
    const subPath = join(sup, 'sub');
    const r = await runCli(['run', 'new', 'in submodule', '--repo', subPath], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(field(r.stdout, 'repo'), realpathSync(subPath));
    assert.ok(existsSync(field(r.stdout, 'worktree')));
  } finally {
    rmSync(sup, { recursive: true, force: true });
  }
});

test('discuss makes no branch and no worktree but writes the run', async () => {
  const before = g('branch', '--list');
  const r = await runCli(['run', 'new', 'Which db?', '--repo', repo, '--workflow', 'discuss'], env());
  assert.equal(r.code, 0, r.stderr);
  assert.equal(field(r.stdout, 'worktree'), 'none');
  assert.equal(field(r.stdout, 'branch'), 'none');
  const id = field(r.stdout, 'run id');
  assert.equal(g('branch', '--list'), before);
  assert.ok(!existsSync(join(repo, '.worktrees')));
  const first = JSON.parse(readFileSync(join(home.dir, 'runs', id, 'journal.jsonl'), 'utf8').split('\n')[0]);
  assert.equal(first.kind, 'run_started');
  assert.equal(first.workflow, 'discuss');
});

test('status shows the PR url from run_ended, else the last delegation_done url, ignoring ci pr numbers', async () => {
  const id = await runGoal('pr url');
  const { appendEvent } = await import('../lib/journal.mjs');
  appendEvent(id, 'ci', { pr: 12, status: 'pass' });
  let r = await runCli(['run', 'status', id], env());
  assert.match(r.stdout, /pr: none/);
  appendEvent(id, 'delegation_done', { prUrls: ['https://example.com/pr/1', 'https://example.com/pr/2'] });
  r = await runCli(['run', 'status', id], env());
  assert.match(r.stdout, /pr: https:\/\/example\.com\/pr\/2/);
  appendEvent(id, 'run_ended', { outcome: 'done', prUrl: 'https://example.com/pr/3' });
  r = await runCli(['run', 'status', id], env());
  assert.match(r.stdout, /pr: https:\/\/example\.com\/pr\/3/);
});

test('new from a linked worktree of the repo resolves the main checkout', async () => {
  const id = await runGoal('first');
  const r = await runCli(['run', 'new', 'second goal', '--repo', join(repo, '.worktrees', id)], env());
  assert.equal(r.code, 0, r.stderr);
  assert.equal(field(r.stdout, 'repo'), repo);
});
