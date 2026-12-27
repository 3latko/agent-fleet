import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

// ---- the base is the latest on origin, and sync (D45) ----

const ID = ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const at = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commitIn = (cwd, file) => {
  writeFileSync(join(cwd, file), `${file}\n`);
  at(cwd, 'add', file);
  at(cwd, ...ID, 'commit', '-qm', `chore: ${file}`);
  return at(cwd, 'rev-parse', 'HEAD');
};

// An origin whose main is one or more commits ahead of the repo's local main after push().
function withRemote(t) {
  const remote = mkdtempSync(join(tmpdir(), 'fleet-remote-'));
  const other = mkdtempSync(join(tmpdir(), 'fleet-other-'));
  t.after(() => [remote, other].forEach((d) => rmSync(d, { recursive: true, force: true })));
  at(remote, 'init', '-q', '--bare', '-b', 'main');
  g('remote', 'add', 'origin', remote);
  g('push', '-q', 'origin', 'main');
  at(other, 'clone', '-q', remote, '.');
  const push = (file) => {
    const sha = commitIn(other, file);
    at(other, 'push', '-q', 'origin', 'main');
    return sha;
  };
  return { remote, push };
}

const sync = (id, ...extra) => runCli(['run', 'sync', id, ...extra], env());
const headOf = (id) => at(join(repo, '.worktrees', id), 'rev-parse', 'HEAD');

test('new starts from the fetched main, not the stale local one, and leaves local main alone', async (t) => {
  const { push } = withRemote(t);
  const local = g('rev-parse', 'main');
  const latest = push('upstream.txt');
  const r = await newRun();
  const id = field(r.stdout, 'run id');
  assert.equal(headOf(id), latest);
  assert.match(field(r.stdout, 'base'), /^origin\/main [0-9a-f]+$/);
  assert.doesNotMatch(r.stdout, /WARNING/);
  assert.equal(g('rev-parse', 'main'), local);
  // The empty branch is still cleaned up, although local main trails it.
  const c = await runCli(['run', 'cleanup', id], env());
  assert.equal(c.code, 0, c.stderr);
  assert.equal(g('branch', '--list', `agent/run-${id}`), '');
});

test('new warns that unpushed commits of local main are not included', async (t) => {
  withRemote(t);
  const mine = commitIn(repo, 'local.txt');
  const r = await newRun();
  assert.match(r.stdout, /WARNING: local main has 1 commit\(s\) that are not on origin\/main/);
  assert.notEqual(headOf(field(r.stdout, 'run id')), mine);
  assert.equal(g('rev-parse', 'main'), mine);
});

test('new without a remote uses the local branch and says so', async () => {
  const r = await newRun();
  assert.match(r.stdout, /WARNING: no origin remote/);
});

test('a failed fetch stops new before anything is made; --allow-stale goes on and says so', async (t) => {
  const { remote } = withRemote(t);
  rmSync(remote, { recursive: true, force: true });
  const r = await runCli(['run', 'new', 'x', '--repo', repo], env());
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cannot fetch main from origin/);
  assert.ok(!existsSync(join(repo, '.worktrees')));
  assert.ok(!existsSync(join(home.dir, 'runs')));
  const s = await newRun('--allow-stale');
  assert.match(s.stdout, /WARNING: fetch failed, origin\/main may be stale/);
});

test('sync moves a run with no commits to a main that advanced after it started', async (t) => {
  const { push } = withRemote(t);
  const id = await runGoal('plan approved later');
  const latest = push('later.txt');
  const r = await sync(id);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /updated: 1 new commit/);
  assert.match(r.stdout, /  later\.txt/);
  assert.equal(headOf(id), latest);
  assert.match((await sync(id)).stdout, /up to date with origin\/main/);
});

test('sync never rewrites a branch with its own commits', async (t) => {
  const { push } = withRemote(t);
  const id = await runGoal('half built');
  const mine = commitIn(join(repo, '.worktrees', id), 'mine.txt');
  push('later.txt');
  const r = await sync(id);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /WARNING: not updated: .* lacks 1 commit\(s\) .* has 1 of its own/);
  assert.equal(headOf(id), mine);
});

test('sync fails when the fetch fails, and keeps uncommitted work it would overwrite', async (t) => {
  const { remote, push } = withRemote(t);
  const id = await runGoal('dirty');
  const before = headOf(id);
  push('clash.txt');
  writeFileSync(join(repo, '.worktrees', id, 'clash.txt'), 'wip');
  const clash = await sync(id);
  assert.equal(clash.code, 1);
  assert.match(clash.stderr, /cannot fast-forward/);
  assert.equal(readFileSync(join(repo, '.worktrees', id, 'clash.txt'), 'utf8'), 'wip');
  rmSync(remote, { recursive: true, force: true });
  const r = await sync(id);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cannot fetch main/);
  assert.equal(headOf(id), before);
});

test('sync brings back a deleted worktree with its commits', async () => {
  const id = await runGoal('lost folder');
  const wt = join(repo, '.worktrees', id);
  const mine = commitIn(wt, 'mine.txt');
  rmSync(wt, { recursive: true, force: true });
  const r = await sync(id);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /recreated the worktree from agent\/run-/);
  assert.equal(headOf(id), mine);
});

test('sync restores a deleted branch from origin, and refuses when recorded commits are nowhere', async (t) => {
  withRemote(t);
  const id = await runGoal('lost branch');
  const branch = `agent/run-${id}`;
  const wt = join(repo, '.worktrees', id);
  const mine = commitIn(wt, 'mine.txt');
  g('push', '-q', 'origin', branch);
  const drop = () => {
    g('worktree', 'remove', '--force', wt);
    g('branch', '-D', branch);
  };
  drop();
  const r = await sync(id);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(headOf(id), mine);
  drop();
  g('push', '-q', 'origin', '--delete', branch);
  g('update-ref', '-d', `refs/remotes/origin/${branch}`);
  const { appendEvent } = await import('../lib/journal.mjs');
  appendEvent(id, 'step', { step: 'commit', status: 'done' });
  const gone = await sync(id);
  assert.equal(gone.code, 1);
  assert.match(gone.stderr, /is gone, locally and on origin/);
  assert.ok(!existsSync(wt));
});

test('sync recreates a branch that never had commits, loudly', async () => {
  const id = await runGoal('cleaned');
  assert.equal((await runCli(['run', 'cleanup', id], env())).code, 0);
  const r = await sync(id);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /WARNING: .* was gone and had no recorded commits/);
  assert.ok(existsSync(join(repo, '.worktrees', id, 'README.md')));
});

test('sync refuses a run without a worktree', async () => {
  const d = await runCli(['run', 'new', 'Which db?', '--repo', repo, '--workflow', 'discuss'], env());
  const r = await sync(field(d.stdout, 'run id'));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /has no worktree/);
});

test('sync never overwrites an ignored file that the new base tracks', async (t) => {
  const { push } = withRemote(t);
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '.env\n');
  const id = await runGoal('ignored file');
  const env_ = join(repo, '.worktrees', id, '.env');
  writeFileSync(env_, 'mine');
  const before = headOf(id);
  push('.env');
  const r = await sync(id);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cannot fast-forward/);
  assert.equal(readFileSync(env_, 'utf8'), 'mine');
  assert.equal(headOf(id), before);
});

test('sync refuses to restore a branch from an older copy on origin', async (t) => {
  withRemote(t);
  const id = await runGoal('older copy');
  const branch = `agent/run-${id}`;
  const wt = join(repo, '.worktrees', id);
  commitIn(wt, 'one.txt');
  g('push', '-q', 'origin', branch);
  const last = commitIn(wt, 'two.txt');
  const { appendEvent } = await import('../lib/journal.mjs');
  appendEvent(id, 'step', { step: 'commit', status: 'done', note: `${last.slice(0, 7)} chore: two` });
  g('worktree', 'remove', '--force', wt);
  g('branch', '-D', branch);
  const r = await sync(id);
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`does not contain ${last.slice(0, 7)}`));
  assert.equal(g('branch', '--list', branch), '');
  assert.ok(!existsSync(wt));
});

test('sync drops only its own record of a missing worktree', async () => {
  const id = await runGoal('own entry');
  const other = join(repo, '.worktrees', 'someone-else');
  g('worktree', 'add', '-q', '-b', 'else', other, 'main');
  rmSync(other, { recursive: true, force: true });
  rmSync(join(repo, '.worktrees', id), { recursive: true, force: true });
  const r = await sync(id);
  assert.equal(r.code, 0, r.stderr);
  assert.match(g('worktree', 'list'), /someone-else/);
});

test('sync refuses to restore a branch when origin cannot be checked', async (t) => {
  const { remote } = withRemote(t);
  const id = await runGoal('offline');
  const branch = `agent/run-${id}`;
  g('worktree', 'remove', '--force', join(repo, '.worktrees', id));
  g('branch', '-D', branch);
  rmSync(remote, { recursive: true, force: true });
  const r = await sync(id, '--allow-stale');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /origin could not be checked/);
  assert.equal(g('branch', '--list', branch), '');
});

test('sync never moves the main checkout, even when the run folder is not a worktree', async (t) => {
  const { push } = withRemote(t);
  const id = await runGoal('not a worktree');
  const wt = join(repo, '.worktrees', id);
  g('worktree', 'remove', '--force', wt);
  mkdirSync(wt);
  g('checkout', '-q', `agent/run-${id}`);
  const before = g('rev-parse', 'HEAD');
  push('later.txt');
  const r = await sync(id);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /is not the run's worktree/);
  assert.equal(g('rev-parse', 'HEAD'), before);
});

test('sync refuses to move over an uncommitted edit, also with merge.autostash on', async (t) => {
  const { push } = withRemote(t);
  g('config', 'merge.autostash', 'true');
  const id = await runGoal('autostash');
  const file = join(repo, '.worktrees', id, 'README.md');
  writeFileSync(file, 'mine\n');
  const before = headOf(id);
  push('README.md');
  const r = await sync(id);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cannot fast-forward/);
  assert.equal(readFileSync(file, 'utf8'), 'mine\n');
  assert.equal(headOf(id), before);
});
