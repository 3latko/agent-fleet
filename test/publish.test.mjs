import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempHome, tempRepo, runCli } from './helpers.mjs';

let home;
let repo;
let remote;
let tools;
let id;
let wt;

const GH = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(__dirname + '/gh.log', JSON.stringify(args) + '\\n');
const state = __dirname + '/pr-open';
if (args[0] === 'api') console.log('me');
else if (args[1] === 'list') console.log(fs.existsSync(state) ? '[{"url":"https://github.com/o/r/pull/1"}]' : '[]');
else if (args[1] === 'create') { fs.writeFileSync(state, ''); console.log('https://github.com/o/r/pull/1'); }
`;

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const env = () => ({
  FLEET_HOME: home.dir,
  FLEET_GH: join(tools, 'gh'),
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'commit.gpgsign',
  GIT_CONFIG_VALUE_0: 'false',
});
const put = (root, file, text) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};
const policy = (p) => put(repo, '.claude/agent-fleet.json', JSON.stringify(p));
const journal = () => readFileSync(join(home.dir, 'runs', id, 'journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const ghCalls = () => (existsSync(join(tools, 'gh.log')) ? readFileSync(join(tools, 'gh.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const onRemote = () => g(remote, 'branch', '--list', `agent/run-${id}`) !== '';

beforeEach(async () => {
  home = tempHome();
  repo = realpathSync(tempRepo());
  remote = mkdtempSync(join(tmpdir(), 'fleet-remote-'));
  tools = mkdtempSync(join(tmpdir(), 'fleet-tools-'));
  writeFileSync(join(tools, 'gh'), GH);
  chmodSync(join(tools, 'gh'), 0o755);
  put(repo, 'test/a.test.js', 'one\ntwo\n');
  put(repo, '.gitignore', '.claude/\n');
  g(repo, 'add', '.');
  g(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'chore: base');
  g(remote, 'init', '-q', '--bare', '-b', 'main');
  g(repo, 'remote', 'add', 'origin', remote);
  g(repo, 'push', '-q', 'origin', 'main');
  const r = await runCli(['run', 'new', 'Add a thing', '--repo', repo], env());
  assert.equal(r.code, 0, r.stderr);
  id = /run id: (\S+)/.exec(r.stdout)[1];
  wt = join(repo, '.worktrees', id);
});
afterEach(() => {
  home.cleanup();
  for (const d of [repo, remote, tools]) rmSync(d, { recursive: true, force: true });
});

const commit = (files, extra = [], subject = 'feat: add a thing') =>
  runCli(['run', 'commit', id, '-m', subject, ...extra, '--', ...files], env());
const pr = (...extra) => {
  writeFileSync(join(tools, 'body.md'), '## Summary\nA thing.\n');
  return runCli(['run', 'pr', id, '--title', 'feat: add a thing', '--body-file', join(tools, 'body.md'), ...extra], env());
};
async function committed(file = 'a.txt', text = 'x\n') {
  put(wt, file, text);
  const r = await commit([file]);
  assert.equal(r.code, 0, r.stderr);
  return r;
}

test('a failing check blocks the commit and prints only the last 40 lines', async () => {
  policy({ checks: ['echo first', 'seq 1 100; exit 3', 'echo never'] });
  put(wt, 'a.txt', 'x\n');
  const r = await commit(['a.txt']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /check failed \(3\)/);
  assert.match(r.stderr, /\n61\n/);
  assert.doesNotMatch(r.stderr, /\n60\n/);
  assert.equal(g(wt, 'rev-list', '--count', 'main..HEAD'), '0');
  assert.deepEqual(journal().filter((e) => e.kind === 'check').map((e) => e.ok), [true, false]);
});

test('only named files are committed, with trailers and checks.json', async () => {
  policy({ checks: ['true'] });
  put(wt, 'a.txt', 'x\n');
  put(wt, 'other.txt', 'y\n');
  g(wt, 'add', 'other.txt');
  const r = await commit(['a.txt']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(g(wt, 'show', '--name-only', '--format=', 'HEAD'), 'a.txt');
  assert.match(r.stdout, /left uncommitted:\nA? *.*other\.txt/);
  const message = g(wt, 'log', '-1', '--format=%B');
  assert.match(message, new RegExp(`\\n\\nAgent-Run: ${id}\\nAgent: main\\nCo-Authored-By: `));
  assert.ok(!existsSync(join(home.dir, 'runs', id, 'checks.json')), 'a dirty worktree records nothing');
  assert.equal((await commit(['other.txt'])).code, 0);
  const record = JSON.parse(readFileSync(join(home.dir, 'runs', id, 'checks.json'), 'utf8'));
  assert.equal(record.commit, g(wt, 'rev-parse', 'HEAD'));
  assert.deepEqual(record.checks, ['true']);
});

test('the trailers name the builder and keep one Co-Authored-By; a deleted file can be named', async () => {
  const { appendEvent } = await import('../lib/journal.mjs');
  appendEvent(id, 'delegation', { agent: 'agent-fleet:builder', model: 'sonnet', brief: 'goal' });
  writeFileSync(join(tools, 'msg'), 'Why.\n\nCo-Authored-By: A <a@example.com>\nCo-Authored-By: B <b@example.com>\n');
  unlinkSync(join(wt, 'README.md'));
  const r = await commit(['README.md'], ['--body-file', join(tools, 'msg')]);
  assert.equal(r.code, 0, r.stderr);
  const message = g(wt, 'log', '-1', '--format=%B');
  assert.match(message, /Agent: builder\nModel: sonnet\nCo-Authored-By: A <a@example\.com>$/);
  assert.doesNotMatch(message, /B <b@/);
});

test('commit refuses outside files, folders, secrets, bad subjects and --no-checks', async () => {
  policy({ checks: ['true'], commit: { subjectPattern: 'T\\d+' } });
  put(wt, 'd/a.txt', 'x\n');
  put(wt, '.env', 'A=1\n');
  const cases = [
    [['../../README.md'], [], 'feat: T1 a', /outside the worktree/],
    [['d'], [], 'feat: T1 a', /not folders/],
    [['.env'], [], 'feat: T1 a', /secret/],
    [['nope.txt'], [], 'feat: T1 a', /no such file/],
    [['d/a.txt'], [], 'add a T1', /Conventional/],
    [['d/a.txt'], [], 'feat: add', /must match/],
    [['d/a.txt'], ['--no-checks'], 'feat: T1 a', /--no-checks is refused/],
    [['README.md'], [], 'feat: T1 a', /nothing to commit/],
  ];
  for (const [files, extra, subject, expected] of cases) {
    const r = await commit(files, extra, subject);
    assert.equal(r.code, 1, `${files} ${subject}`);
    assert.match(r.stderr, expected);
  }
  assert.equal(g(wt, 'rev-list', '--count', 'main..HEAD'), '0');
});

test('ask mode without approval pushes nothing; with approval the branch arrives and the PR opens, then updates', async () => {
  policy({ push: 'ask', reviewers: { default: ['me', 'you'] } });
  await committed();
  let r = await pr();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no approval/);
  assert.ok(!onRemote());
  assert.equal(ghCalls().length, 0);

  await runCli(['run', 'approve-push', id], env());
  r = await pr();
  assert.equal(r.code, 0, r.stderr);
  assert.ok(onRemote());
  assert.match(r.stdout, /opened: https:\/\/github\.com\/o\/r\/pull\/1/);
  assert.match(r.stdout, /no checks ran/);
  const create = ghCalls().find((c) => c[1] === 'create');
  assert.equal(create[create.indexOf('--base') + 1], 'main');
  assert.equal(create[create.indexOf('--reviewer') + 1], 'you');
  assert.match(readFileSync(join(home.dir, 'runs', id, 'pr-body.md'), 'utf8'), /no checks ran\n\nRun id: /);
  assert.equal(journal().find((e) => e.step === 'pr').prUrl, 'https://github.com/o/r/pull/1');
  assert.match((await runCli(['run', 'status', id], env())).stdout, /pr: https:\/\/github\.com\/o\/r\/pull\/1/);

  await committed('b.txt');
  r = await pr();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /updated: /);
  assert.equal(ghCalls().filter((c) => c[1] === 'create').length, 1);
  assert.equal(g(remote, 'rev-parse', `agent/run-${id}`), g(wt, 'rev-parse', 'HEAD'));
});

test('a rejected push reports the error and does not force', async () => {
  await committed();
  const theirs = g(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit-tree', '-m', 'theirs', 'main^{tree}');
  g(repo, 'push', '-q', 'origin', `${theirs}:refs/heads/agent/run-${id}`);
  const r = await pr();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /push failed/);
  assert.match(r.stderr, /rejected/);
  assert.equal(g(remote, 'rev-parse', `agent/run-${id}`), theirs);
  assert.equal(ghCalls().length, 0);
});

test('gate: no commits and uncommitted changes block', async () => {
  let r = await pr('--check');
  assert.match(r.stderr, /no commits/);
  await committed();
  put(wt, 'loose.txt', 'x\n');
  r = await pr();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /uncommitted changes/);
  assert.ok(!onRemote());
});

test('gate: a conflict with the base blocks', async () => {
  await committed('README.md', 'ours\n');
  put(repo, 'README.md', 'theirs\n');
  g(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qam', 'chore: theirs');
  g(repo, 'push', '-q', 'origin', 'main');
  const r = await pr();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /conflicts with main\nREADME\.md/);
  assert.ok(!onRemote());
});

test('gate: a failing check blocks, and checks that passed on the commit do not run twice', async () => {
  const count = join(tools, 'count');
  policy({ checks: [`echo run >> ${count}`, `test ! -e ${join(tools, 'broken')}`] });
  await committed();
  const runs = () => readFileSync(count, 'utf8').trim().split('\n').length;
  let r = await pr('--check');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /already passed/);
  assert.equal(runs(), 1);

  writeFileSync(join(tools, 'broken'), '');
  g(wt, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'chore: more');
  r = await pr();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /check failed/);
  assert.equal(runs(), 2);
  assert.ok(!onRemote());
});

test('gate: a file outside the builder brief blocks; without a list the files are printed', async () => {
  await committed('a.txt');
  let r = await pr('--check');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /changed files:\n {2}a\.txt/);

  const { appendEvent } = await import('../lib/journal.mjs');
  appendEvent(id, 'delegation', { agent: 'agent-fleet:builder', brief: `run id: ${id}\nfiles: a.txt, ${join(wt, 'src')}/\n\ngoal` });
  await committed('src/b.txt');
  r = await pr('--check');
  assert.equal(r.code, 0, r.stderr);
  await committed('stray.txt');
  r = await pr();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /outside the builder brief's files\nstray\.txt/);
  assert.ok(!onRemote());
});

const brief = async (files, goal = 'goal') => {
  const { appendEvent } = await import('../lib/journal.mjs');
  appendEvent(id, 'delegation', { agent: 'agent-fleet:builder', brief: `run id: ${id}\n${files ? `files: ${files}\n` : ''}\n${goal}` });
};

test('gate: a first builder brief without files refuses nothing, whatever later briefs list', async () => {
  await brief(null, 'x'.repeat(3000)); // long enough to be kept in a file
  await brief('a.txt');
  await committed('a.txt');
  await committed('stray.txt');
  const r = await pr('--check');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /changed files:\n {2}a\.txt\n {2}stray\.txt/);
});

test('gate: --allow-file lets files through, persists for the run and is named in the PR body', async () => {
  await brief('a.txt');
  await committed('a.txt');
  await committed('b.txt');
  await committed('c.txt');
  let r = await pr('--check', '--allow-file', 'b.txt');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /outside the builder brief's files\nc\.txt/);
  r = await pr('--check', '--allow-file', `${join(wt, 'c.txt')}`);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /allowed with --allow-file: b\.txt, c\.txt/);
  r = await pr();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(journal().filter((e) => e.step === 'allow-file').map((e) => e.file), ['b.txt', 'c.txt']);
  assert.match(readFileSync(join(home.dir, 'runs', id, 'pr-body.md'), 'utf8'), /## Files let through with --allow-file\n- `b\.txt`\n- `c\.txt`/);
});

test('gate: --allow-file takes several paths and refuses outside paths, folders and empty values', async () => {
  await brief('a.txt');
  await committed('src/b.txt');
  await committed('c.txt');
  for (const bad of ['../x.txt', join(repo, 'README.md'), '', 'src']) {
    const r = await pr('--check', '--allow-file', bad);
    assert.equal(r.code, 1, bad);
    assert.match(r.stderr, /--allow-file: (outside the worktree|name a file)/);
  }
  assert.equal(journal().filter((e) => e.step === 'allow-file').length, 0);
  const r = await pr('--check', '--allow-file', 'src/b.txt', '--allow-file=c.txt');
  assert.equal(r.code, 0, r.stderr);
});

test('a test file that lost lines is flagged in the output and the body; one that only gained is not', async () => {
  await committed('test/a.test.js', 'one\ntwo\nthree\n');
  let r = await pr();
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /lost lines/);

  await committed('test/a.test.js', 'one\nthree\n');
  r = await pr();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /test files that lost lines:\n {2}test\/a\.test\.js \(lost 1 line/);
  assert.match(readFileSync(join(home.dir, 'runs', id, 'pr-body.md'), 'utf8'), /## Test files that lost lines\n- test\/a\.test\.js/);
});

test('list shows open runs newest first', async () => {
  const other = /run id: (\S+)/.exec((await runCli(['run', 'new', 'Second goal', '--repo', repo], env())).stdout)[1];
  await runCli(['journal', 'step', id, 'plan', 'done'], env());
  let r = await runCli(['run', 'list'], env());
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.deepEqual(lines.map((l) => l.split(' | ')[0]), [id, other].sort().reverse());
  assert.match(r.stdout, /Add a thing \| plan done \| no PR/);
  await runCli(['journal', 'end', other, '--outcome', 'done'], env());
  r = await runCli(['run', 'list'], env());
  assert.doesNotMatch(r.stdout, /Second goal/);
});

test('the gate says loudly when it could not fetch the base', async () => {
  await committed();
  g(repo, 'remote', 'set-url', 'origin', join(tools, 'nowhere'));
  const r = await pr('--check');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /WARNING: fetch of main failed/);
});
