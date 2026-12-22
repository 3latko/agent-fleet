import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, statSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempHome, tempRepo } from './helpers.mjs';
import { fleetHome, runDir, ensureDir } from '../lib/paths.mjs';
import { loadConfig, DEFAULT_CONFIG } from '../lib/config.mjs';
import { loadPolicy, reviewersFor, isProtected, DEFAULT_POLICY } from '../lib/policy.mjs';
import { scrub } from '../lib/scrub.mjs';
import { makeRunId, isRunId, branchFor } from '../lib/runid.mjs';

test('paths: FLEET_HOME wins, runDir and ensureDir', () => {
  const h = tempHome();
  try {
    assert.equal(fleetHome(), h.dir);
    assert.equal(runDir('x'), join(h.dir, 'runs', 'x'));
    const d = ensureDir(join(h.dir, 'a', 'b'));
    assert.equal(statSync(d).mode & 0o777, 0o700);
  } finally {
    h.cleanup();
  }
});

test('config: defaults without a file, merge, invalid JSON names the file', () => {
  const h = tempHome();
  try {
    assert.deepEqual(loadConfig(), DEFAULT_CONFIG);
    writeFileSync(join(h.dir, 'config.json'), JSON.stringify({ port: 9000, github: { pollSeconds: 5 } }));
    const c = loadConfig();
    assert.equal(c.port, 9000);
    assert.equal(c.github.pollSeconds, 5);
    assert.equal(c.github.enabled, true);
    writeFileSync(join(h.dir, 'config.json'), '{nope');
    assert.throws(() => loadConfig(), /config\.json/);
  } finally {
    h.cleanup();
  }
});

test('policy: defaults with no file', () => {
  const repo = tempRepo();
  try {
    const { policy, path } = loadPolicy(repo);
    assert.equal(path, null);
    assert.deepEqual(policy, DEFAULT_POLICY);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('policy: found from a subfolder, merged over defaults', () => {
  const repo = tempRepo();
  try {
    mkdirSync(join(repo, '.claude'));
    writeFileSync(
      join(repo, '.claude', 'agent-fleet.json'),
      JSON.stringify({ push: 'ask', reviewers: { default: ['a'], byAuthor: { a: ['b'] } } }),
    );
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    const { policy, path } = loadPolicy(join(repo, 'src', 'deep'));
    assert.equal(realpathSync(path), realpathSync(join(repo, '.claude', 'agent-fleet.json')));
    assert.equal(policy.push, 'ask');
    assert.deepEqual(policy.protectedBranches, ['main', 'master']);
    assert.deepEqual(reviewersFor(policy, 'a'), ['b']);
    assert.deepEqual(reviewersFor(policy, 'z'), ['a']);
    assert.equal(isProtected(policy, 'main'), true);
    assert.equal(isProtected(policy, 'agent/run-x'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('policy: a worktree uses the main repo policy', () => {
  const repo = tempRepo();
  try {
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'agent-fleet.json'), JSON.stringify({ push: 'ask' }));
    const wt = join(repo, '.worktrees', 'r1');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'agent/run-r1', wt], { cwd: repo, stdio: 'ignore' });
    const { policy, path } = loadPolicy(wt);
    assert.equal(policy.push, 'ask');
    assert.equal(realpathSync(path), realpathSync(join(repo, '.claude', 'agent-fleet.json')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('policy: unknown keys are rejected', () => {
  const repo = tempRepo();
  try {
    mkdirSync(join(repo, '.claude'));
    const f = join(repo, '.claude', 'agent-fleet.json');
    writeFileSync(f, JSON.stringify({ pushh: 'ask' }));
    assert.throws(() => loadPolicy(repo), /unknown key "pushh"/);
    writeFileSync(f, JSON.stringify({ parallel: { max: 2 } }));
    assert.throws(() => loadPolicy(repo), /parallel\.max/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('scrub: each pattern', () => {
  const cases = [
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'gho_abcdefghijklmnopqrstuvwxyz0123456789',
    'ghs_abcdefghijklmnopqrstuvwxyz0123456789',
    'github_pat_11ABCDEFG0abcdefghij_klmnop',
    'AKIAABCDEFGHIJKLMNOP',
    'sk-abcdefghijklmnopqrstuvwx',
    'sk-ant-api03-abcdefghijklmnop',
  ];
  for (const c of cases) {
    const out = scrub(`x ${c} y`);
    assert.ok(!out.includes(c), c);
    assert.match(out, /\[REDACTED\]/);
  }
  assert.equal(scrub('Authorization: Bearer abc123def456.xyz'), 'Authorization: Bearer [REDACTED]');
  assert.equal(scrub('password=hunter2 ok'), 'password=[REDACTED] ok');
  assert.equal(scrub('TOKEN: abc123'), 'TOKEN: [REDACTED]');
  assert.equal(scrub('secret="a b c"'), 'secret=[REDACTED]');
  const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----';
  assert.equal(scrub(`a\n${key}\nb`), 'a\n[REDACTED]\nb');
  assert.equal(scrub('nothing to see'), 'nothing to see');
});

test('runid: slug, truncation, time format, branches', () => {
  const now = new Date(Date.UTC(2026, 11, 17, 18, 30));
  assert.equal(makeRunId('Fix login redirect!', now), '20261217-1830-fix-login-redirect');
  const long = makeRunId('a very long goal that goes on and on', now);
  assert.equal(long.slice(14), 'a-very-long-goal-that-go');
  assert.equal(long.slice(14).length, 24);
  assert.equal(makeRunId('abc---', now), '20261217-1830-abc');
  assert.equal(makeRunId('???', now), '20261217-1830-run');
  assert.ok(isRunId('20261217-1830-fix-login-redirect'));
  // A goal that fills the whole slug: the id made from it must be valid.
  const full = makeRunId('parseDuration accepts hours and seconds', now);
  assert.equal(full, '20261217-1830-parseduration-accepts-ho');
  assert.ok(isRunId(full));
  assert.ok(!isRunId('2026-12-17'));
  assert.ok(!isRunId('20261217-1830-Bad'));
  assert.ok(!isRunId('20261217-1830-' + 'a'.repeat(25)));
  assert.equal(branchFor('20261217-1830-x'), 'agent/run-20261217-1830-x');
  assert.equal(branchFor('20261217-1830-x', 2), 'agent/run-20261217-1830-x-t2');
});

test('scrub: secret shapes with prefixes, JSON quoting and colons', () => {
  const cases = [
    ['GITHUB_TOKEN=abc123def456', 'GITHUB_TOKEN=[REDACTED]'],
    ['NPM_TOKEN=x', 'NPM_TOKEN=[REDACTED]'],
    ['DB_PASSWORD=hunter2', 'DB_PASSWORD=[REDACTED]'],
    ['client_secret=x', 'client_secret=[REDACTED]'],
    ['AWS_SECRET_ACCESS_KEY=x', 'AWS_SECRET_ACCESS_KEY=[REDACTED]'],
    ['{"password":"hunter2"}', '{"password":[REDACTED]}'],
    ['"token": "abc"', '"token": [REDACTED]'],
    ['api_key: x', 'api_key: [REDACTED]'],
    ['Authorization: Bearer x', 'Authorization: Bearer [REDACTED]'],
  ];
  for (const [input, want] of cases) assert.equal(scrub(input), want, input);
});

test('scrub: prose mentioning the keywords without a separator is untouched', () => {
  const t = 'the tokenizer splits a secret santa list; reset your password soon';
  assert.equal(scrub(t), t);
});
