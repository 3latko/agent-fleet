import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempHome, runCli, ROOT } from './helpers.mjs';

const FAKE = join(ROOT, 'test', 'fixtures', 'fake-gh.mjs');
let home;
let work;
beforeEach(() => {
  home = tempHome();
  work = mkdtempSync(join(tmpdir(), 'fleet-ciwait-'));
});
afterEach(() => {
  home.cleanup();
  rmSync(work, { recursive: true, force: true });
});

const ck = (name, bucket) => ({ name, bucket, link: `https://example.com/${name}` });
const env = (checks, extra = {}) => ({
  FLEET_HOME: home.dir,
  FLEET_GH: FAKE,
  FLEET_WAIT_SEC: '0',
  FAKE_GH_CHECKS: JSON.stringify(checks),
  FAKE_GH_LOG: join(work, 'calls.log'),
  ...extra,
});
const lineCount = (s) => s.trim().split('\n').length;

test('all checks pass: exit 0', async () => {
  const r = await runCli(['ci-wait', '12', '--repo', 'o/r'], env([ck('build', 'pass'), ck('lint', 'skipping')], { FLEET_WAIT_SEC: '0.05' }));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /pass for PR 12/);
  assert.ok(lineCount(r.stdout) <= 6);
  const calls = readFileSync(join(work, 'calls.log'), 'utf8');
  assert.match(calls, /--watch/);
  assert.match(calls, /"--repo","o\/r"/);
});

test('a failed check: exit 1, names it with its link', async () => {
  const r = await runCli(['ci-wait', '12', '--fail-fast'], env([ck('build', 'pass'), ck('unit', 'fail')], { FLEET_WAIT_SEC: '0.05' }));
  assert.equal(r.code, 1);
  assert.match(r.stdout, /failed: unit https:\/\/example.com\/unit/);
  assert.ok(lineCount(r.stdout) <= 6);
  assert.match(readFileSync(join(work, 'calls.log'), 'utf8'), /--fail-fast/);
});

test('still pending at the maximum: watch is killed, exit 2', async () => {
  const r = await runCli(['ci-wait', '12', '--max-minutes', '1'], env([ck('build', 'pass'), ck('e2e', 'pending')], { FAKE_GH_WATCH_HANG: '1' }));
  assert.equal(r.code, 2);
  assert.match(r.stdout, /pending for PR 12/);
  assert.match(r.stdout, /e2e/);
  assert.ok(lineCount(r.stdout) <= 6);
});

test('checks that appear on a later try are waited for', async () => {
  const r = await runCli(['ci-wait', '12'], env([ck('build', 'pass')], { FAKE_GH_EMPTY_POLLS: '2', FAKE_GH_STATE: join(work, 'n') }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
});

test('no checks ever appear: exit 3', async () => {
  const r = await runCli(['ci-wait', '12'], env([]));
  assert.equal(r.code, 3);
  assert.match(r.stdout, /no checks appeared/);
});

test('gh missing: exit 3', async () => {
  const r = await runCli(['ci-wait', '12'], env([ck('a', 'pass')], { FLEET_GH: '/nonexistent/gh' }));
  assert.equal(r.code, 3);
  assert.match(r.stdout, /gh not found/);
});

test('bad arguments exit 3', async () => {
  assert.equal((await runCli(['ci-wait'], env([]))).code, 3);
  assert.equal((await runCli(['ci-wait', '1', '--bogus'], env([]))).code, 3);
});

test('--run with a valid but missing run exits 3 and writes nothing', async () => {
  const id = '20261218-1000-no-such';
  const r = await runCli(['ci-wait', '12', '--run', id], env([ck('build', 'pass')]));
  assert.equal(r.code, 3);
  assert.match(r.stdout, new RegExp(`ci-wait: error: no such run ${id}`));
  assert.equal(existsSync(join(home.dir, 'runs', id)), false);
});

test('--run with a path-like id exits 3 and writes outside nothing', async () => {
  const r = await runCli(['ci-wait', '12', '--run', '../../escaped'], env([ck('build', 'pass')]));
  assert.equal(r.code, 3);
  assert.match(r.stdout, /no such run/);
  assert.equal(existsSync(join(home.dir, 'runs')), false);
  assert.equal(existsSync(join(home.dir, '..', 'escaped')), false);
});

test('SIGTERM to ci-wait kills the gh watch child', async () => {
  const pidFile = join(work, 'watch.pid');
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'fleet'), 'ci-wait', '12', '--max-minutes', '5'], {
    env: { ...process.env, ...env([ck('e2e', 'pending')], { FAKE_GH_WATCH_HANG: '1', FAKE_GH_PID_FILE: pidFile, FLEET_WAIT_SEC: '1' }) },
    stdio: 'ignore',
  });
  const closed = new Promise((r) => child.on('close', r));
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(pidFile), 'fake watch started');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  child.kill('SIGTERM');
  await closed;
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      alive = false;
    }
  }
  if (alive) process.kill(pid, 'SIGKILL');
  assert.equal(alive, false, 'gh watch process is gone');
});

test('--run writes a ci event to the run journal', async () => {
  const id = '20261218-1000-ci-journal';
  const e = env([ck('build', 'pass')], { FLEET_WAIT_SEC: '0.05' });
  const started = await runCli(['journal', 'start', id, '--workflow', 'ship'], e);
  assert.equal(started.code, 0, started.stderr);
  const r = await runCli(['ci-wait', '12', '--run', id], e);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const events = readFileSync(join(home.dir, 'runs', id, 'journal.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const ci = events.find((x) => x.kind === 'ci');
  assert.ok(ci, 'a ci event was written');
  assert.equal(ci.result, 'pass');
  assert.equal(ci.pr, '12');
});
