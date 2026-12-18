import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createPoller, nextDelay } from '../board/github/poll.mjs';
import { SEARCH_QUERY, detailsQuery, linkedQuery } from '../board/github/queries.mjs';
import { DEFAULT_CONFIG } from '../lib/config.mjs';
import { tempHome } from './helpers.mjs';

// npm test sets FLEET_GITHUB=off for every file; these tests only ever run the fake gh.
delete process.env.FLEET_GITHUB;

const FAKE = fileURLToPath(new URL('./fixtures/gh/fake-gh-graphql.mjs', import.meta.url));
const GH = { cmd: process.execPath, args: [FAKE] };
const config = DEFAULT_CONFIG;

function setup(env = {}, opts = {}) {
  const h = tempHome();
  const log = join(h.dir, 'calls.log');
  const saved = {};
  const all = { FAKE_GH_LOG: log, FAKE_GH_STATE: join(h.dir, 'state'), ...env };
  for (const [k, v] of Object.entries(all)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const poller = createPoller({ config, home: h.dir, gh: GH, ...opts });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const queries = () => calls().map((a) => a[3].slice('query='.length));
  return {
    dir: h.dir,
    poller,
    calls,
    queries,
    done() {
      poller.stop();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      h.cleanup();
    },
  };
}

const aliases = (q) => (q.match(/^\s*r\d+: repository/gm) || []).length;

test('12 PRs make one search call and two detail calls of at most 10 aliases', async () => {
  const t = setup();
  try {
    const r = await t.poller.pollOnce();
    const qs = t.queries();
    assert.equal(qs.length, 3);
    assert.match(qs[0], /search\(type: ISSUE, first: 50/);
    assert.deepEqual([aliases(qs[1]), aliases(qs[2])], [10, 2]);
    assert.equal(r.status, 'ok');
    assert.equal(r.me, 'alice');
    assert.equal(r.prs.length, 12);
    assert.ok(r.prs.every((p) => p.host === 'github.com'));
    assert.equal(r.rateLimit.remaining, 4900);
  } finally {
    t.done();
  }
});

test('linked URLs outside the searches are fetched with trailerCommits', async () => {
  const urls = ['https://github.com/example-org/demo/pull/20', 'https://github.com/example-org/demo/pull/3', 'https://ghe.example.com/x/y/pull/1', 'not a url'];
  const t = setup({}, { linkedUrls: () => urls });
  try {
    const r = await t.poller.pollOnce();
    const qs = t.queries();
    assert.equal(qs.length, 4); // search, details (11), linked (2)
    assert.ok(!qs[1].includes('trailerCommits'));
    assert.equal(aliases(qs[1]), 10);
    assert.equal(aliases(qs[2]), 1);
    assert.ok(qs[3].includes('trailerCommits'));
    assert.equal(aliases(qs[3]), 2);
    assert.equal(r.prs.length, 13);
    const p3 = r.prs.find((p) => p.number === 3);
    assert.ok(p3.trailerCommits.nodes[0].commit.message.includes('Agent-Run'));
    assert.ok(r.prs.find((p) => p.number === 20).trailerCommits);
    assert.equal(r.prs.filter((p) => p.number === 3).length, 1);
  } finally {
    t.done();
  }
});

test('prs.json is written atomically with mode 0600 and parses', async () => {
  const t = setup();
  try {
    const seen = [];
    const p = createPoller({ config, home: t.dir, gh: GH, onUpdate: (r) => seen.push(r) });
    const r = await p.pollOnce();
    const file = join(t.dir, 'prs.json');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), r);
    assert.equal(seen.length, 1);
    assert.equal(p.current(), r);
  } finally {
    t.done();
  }
});

test('start() loads an existing prs.json so current() has data before the first poll', async () => {
  const t = setup({ FAKE_GH_MODE: 'error' });
  try {
    writeFileSync(join(t.dir, 'prs.json'), JSON.stringify({ status: 'ok', me: 'alice', prs: [{ number: 1 }], fetchedAt: 'x' }));
    const slept = [];
    const p = createPoller({ config, home: t.dir, gh: GH, sleep: (ms) => { slept.push(ms); return new Promise(() => {}); } });
    p.start();
    assert.equal(p.current().prs.length, 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(p.current().status, 'error');
    assert.equal(p.current().prs.length, 1);
    assert.deepEqual(slept, [90000]);
    p.stop();
  } finally {
    t.done();
  }
});

for (const [name, env, gh, status] of [
  ['logged_out', { FAKE_GH_MODE: 'logged_out' }, GH, 'logged_out'],
  ['error', { FAKE_GH_MODE: 'error' }, GH, 'error'],
  ['no_gh', {}, join(tmpdir(), 'definitely-no-gh-here'), 'no_gh'],
]) {
  test(`${name} keeps the previous PRs and only changes status, error and fetchedAt`, async () => {
    const t = setup();
    try {
      let clock = Date.parse('2026-12-18T10:00:00Z');
      const p = createPoller({ config, home: t.dir, gh: GH, now: () => clock });
      const good = await p.pollOnce();
      for (const [k, v] of Object.entries(env)) process.env[k] = v;
      clock += 90000;
      const bad = createPoller({ config, home: t.dir, gh, now: () => clock });
      bad.start();
      bad.stop();
      const r = await bad.pollOnce();
      assert.equal(r.status, status);
      assert.equal(r.prs.length, 12);
      assert.deepEqual(r.prs, good.prs);
      assert.equal(r.me, good.me);
      assert.ok(r.error && !/token/i.test(r.error));
      assert.notEqual(r.fetchedAt, good.fetchedAt);
      delete process.env.FAKE_GH_MODE;
    } finally {
      t.done();
    }
  });
}

test('offline is detected from stderr', async () => {
  const t = setup();
  try {
    const fake = join(t.dir, 'off.mjs');
    writeFileSync(fake, 'process.stderr.write("dial tcp: lookup api.github.com: could not resolve host\\n"); process.exit(1);');
    const r = await createPoller({ config, home: t.dir, gh: { cmd: process.execPath, args: [fake] } }).pollOnce();
    assert.equal(r.status, 'offline');
  } finally {
    t.done();
  }
});

test('error messages never carry tokens', async () => {
  const t = setup();
  try {
    const fake = join(t.dir, 'tok.mjs');
    writeFileSync(fake, 'process.stderr.write("boom ghp_abcdefghijklmnopqrstuvwxyz0123456789 failed\\n"); process.exit(1);');
    const r = await createPoller({ config, home: t.dir, gh: { cmd: process.execPath, args: [fake] } }).pollOnce();
    assert.equal(r.status, 'error');
    assert.ok(!r.error.includes('ghp_'));
  } finally {
    t.done();
  }
});

test('nextDelay: 90 s, 3 min, 6 min, 15 min, then stays at 15 min', () => {
  const secs = [1, 2, 3, 4, 5, 9].map((n) => nextDelay(n, config) / 1000);
  assert.deepEqual(secs, [90, 180, 360, 900, 900, 900]);
  assert.equal(nextDelay(0, config), 90000);
  assert.equal(nextDelay(0, { github: { pollSeconds: 30 } }), 30000);
});

test('the loop backs off after errors and resets after a success', async () => {
  const t = setup({ FAKE_GH_MODE: 'fail_then_ok', FAKE_GH_FAILS: '3' });
  try {
    const slept = [];
    let release;
    let n = 0;
    const p = createPoller({
      config,
      home: t.dir,
      gh: GH,
      sleep: (ms) => {
        slept.push(ms);
        if (++n >= 5) return new Promise((r) => (release = r));
        return Promise.resolve();
      },
    });
    p.start();
    while (slept.length < 5) await new Promise((r) => setTimeout(r, 20));
    p.stop();
    release?.();
    assert.deepEqual(slept.map((ms) => ms / 1000), [90, 180, 360, 90, 90]);
    assert.equal(p.current().status, 'ok');
  } finally {
    t.done();
  }
});

test('rate limit below 50 waits until resetAt plus 5 s and skips details', async () => {
  const resetAt = '2026-12-18T12:00:00Z';
  const t = setup({ FAKE_GH_REMAINING: '10', FAKE_GH_RESET_AT: resetAt });
  try {
    const slept = [];
    const clock = Date.parse(resetAt) - 60000;
    const p = createPoller({ config, home: t.dir, gh: GH, now: () => clock, sleep: (ms) => { slept.push(ms); return new Promise(() => {}); } });
    p.start();
    while (!slept.length) await new Promise((r) => setTimeout(r, 20));
    p.stop();
    assert.equal(p.current().status, 'rate_limited');
    assert.equal(slept[0], 65000);
    assert.equal(t.calls().length, 1);
  } finally {
    t.done();
  }
});

test('refresh() polls at most once per 30 s', async () => {
  const t = setup();
  try {
    let clock = 1_000_000_000_000;
    const p = createPoller({ config, home: t.dir, gh: GH, now: () => clock });
    const a = p.refresh();
    assert.equal(a.ok, true);
    await a.done;
    clock += 10000;
    assert.deepEqual(p.refresh(), { ok: false, retryInSec: 20 });
    assert.equal(t.calls().length, 3);
    clock += 20000;
    const c = p.refresh();
    assert.equal(c.ok, true);
    await c.done;
    assert.equal(t.calls().length, 6);
  } finally {
    t.done();
  }
});

test('FLEET_GITHUB=off and github.enabled=false make no calls', async () => {
  const t = setup({ FLEET_GITHUB: 'off' });
  try {
    t.poller.start();
    await t.poller.pollOnce();
    assert.equal(t.poller.refresh().ok, false);
    assert.deepEqual(t.poller.current(), { status: 'off', prs: [] });
    assert.equal(t.calls().length, 0);
    delete process.env.FLEET_GITHUB;
    const p = createPoller({ config: { github: { enabled: false } }, home: t.dir, gh: GH });
    p.start();
    await p.pollOnce();
    assert.equal(p.current().status, 'off');
    assert.equal(t.calls().length, 0);
  } finally {
    t.done();
  }
});

test('a partial GraphQL error keeps the good PRs and skips the missing ones', async () => {
  const t = setup({ FAKE_GH_MODE: 'partial' });
  try {
    const r = await t.poller.pollOnce();
    assert.equal(r.status, 'ok');
    assert.equal(r.prs.length, 10); // the first alias of each of the two batches is missing
  } finally {
    t.done();
  }
});

test('every query sent is a query, never a mutation', async () => {
  const t = setup({}, { linkedUrls: () => ['https://github.com/example-org/demo/pull/20'] });
  try {
    await t.poller.pollOnce();
    const qs = t.queries();
    assert.ok(qs.length >= 4);
    for (const q of qs) {
      assert.ok(!/mutation/i.test(q));
      assert.match(q, /^query \{/);
    }
    assert.ok(!/mutation/i.test(SEARCH_QUERY));
  } finally {
    t.done();
  }
});

test('search query carries the four searches, viewer and rateLimit', () => {
  for (const s of ['is:pr is:open author:@me', 'is:pr is:open review-requested:@me', 'is:pr is:open reviewed-by:@me -author:@me', 'is:pr is:open involves:@me']) {
    assert.ok(SEARCH_QUERY.includes(JSON.stringify(s)), s);
  }
  assert.match(SEARCH_QUERY, /viewer \{ login \}/);
  assert.match(SEARCH_QUERY, /rateLimit \{ remaining resetAt cost \}/);
});

test('invalid owner, repo and number are rejected; batches are capped at 10', () => {
  const ok = { owner: 'example-org', name: 'demo', number: 1 };
  assert.match(detailsQuery([ok]), /repository\(owner: "example-org", name: "demo"\)/);
  assert.match(linkedQuery([ok]), /trailerCommits: commits\(last: 50\)/);
  for (const bad of [
    { ...ok, owner: 'a") { x } #' },
    { ...ok, name: 'de mo' },
    { ...ok, name: '' },
    { ...ok, owner: 'a/b' },
    { ...ok, number: '1) { x' },
    { ...ok, number: 0 },
  ]) {
    assert.throws(() => detailsQuery([bad]), /invalid/);
    assert.throws(() => linkedQuery([bad]), /invalid/);
  }
  assert.throws(() => detailsQuery(Array(11).fill(ok)), /1 to 10/);
  assert.throws(() => detailsQuery([]), /1 to 10/);
});
