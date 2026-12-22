import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync, writeFileSync, chmodSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempHome, ROOT } from './helpers.mjs';
process.env.FLEET_LIVE = 'off';
import { startBoard } from '../board/server.mjs';
import { stopAll } from '../board/routes.mjs';
import { createFeed } from '../board/github/feed.mjs';
import * as dl from '../board/public/deeplinks.js';

const URL1 = 'https://github.com/example-org/demo/pull/1';
const pr = (over = {}) => ({
  key: 'github.com/example-org/demo#1', url: URL1, title: 'Fix "quotes" & \\ things', headSha: 'aaa', isDraft: false,
  myRole: 'author', author: { login: 'alice', bot: false }, reviewers: [], requested: { me: false }, isRereviewRequested: false,
  newCommitsSinceMyReview: false, ...over,
});
const mk = (opts = {}) => {
  const home = tempHome();
  return { home, feed: createFeed({ home: home.dir, now: () => 1000, ...opts }) };
};

test('the first update is silent, the same state twice adds nothing', () => {
  const { home, feed } = mk();
  assert.deepEqual(feed.update([pr({ reviewers: [{ login: 'bob', state: 'APPROVED' }] })]), []);
  assert.deepEqual(feed.update([pr({ reviewers: [{ login: 'bob', state: 'APPROVED' }] })]), []);
  assert.equal(feed.list().length, 0);
  home.cleanup();
});

test('a new human review, request, re-request and new commits each add one item', () => {
  const { home, feed } = mk();
  const other = (o) => pr({ key: 'github.com/example-org/demo#2', url: 'https://github.com/example-org/demo/pull/2', myRole: 'reviewer', author: { login: 'bob', bot: false }, ...o });
  feed.update([pr(), other()]);
  let added = feed.update([pr({ reviewers: [{ login: 'bob', state: 'CHANGES_REQUESTED' }] }), other()]);
  assert.deepEqual(added.map((i) => [i.kind, i.actor]), [['review', 'bob']]);
  added = feed.update([pr({ reviewers: [{ login: 'bob', state: 'CHANGES_REQUESTED' }] }), other({ requested: { me: true } })]);
  assert.deepEqual(added.map((i) => i.kind), ['request']);
  added = feed.update([pr({ reviewers: [{ login: 'bob', state: 'CHANGES_REQUESTED' }] }), other({ requested: { me: true }, isRereviewRequested: true })]);
  assert.deepEqual(added.map((i) => i.kind), ['rerequest']);
  added = feed.update([pr({ reviewers: [{ login: 'bob', state: 'CHANGES_REQUESTED' }] }), other({ requested: { me: true }, isRereviewRequested: true, newCommitsSinceMyReview: true, headSha: 'bbb' })]);
  assert.deepEqual(added.map((i) => i.kind), ['new_commits']);
  assert.equal(feed.list().length, 4);
  assert.ok(feed.list().every((i) => i.read === false && i.id.includes('github.com/example-org/demo#')));
  // A fresh head sha while commits stay unseen is a new event; the same sha again is not.
  added = feed.update([pr({ reviewers: [{ login: 'bob', state: 'CHANGES_REQUESTED' }] }), other({ requested: { me: true }, isRereviewRequested: true, newCommitsSinceMyReview: true, headSha: 'ccc' })]);
  assert.deepEqual(added.map((i) => i.kind), ['new_commits']);
  home.cleanup();
});

test('bot reviews are not in reviewers, so they add nothing', () => {
  const { home, feed } = mk();
  feed.update([pr()]);
  assert.deepEqual(feed.update([pr({ reviewers: [] })]), []);
  home.cleanup();
});

test('at most 100 items are kept, newest first', () => {
  const { home, feed } = mk();
  feed.update([pr()]);
  for (let i = 0; i < 120; i++) feed.update([pr({ reviewers: [{ login: 'bob', state: i % 2 ? 'APPROVED' : 'COMMENTED' }], headSha: `sha${i}` })]);
  assert.equal(feed.list().length, 100);
  assert.ok(feed.list()[0].id.includes('sha119'));
  home.cleanup();
});

test('markRead, clear, mode 0600 and persistence', () => {
  const { home, feed } = mk();
  feed.update([pr()]);
  feed.update([pr({ reviewers: [{ login: 'bob', state: 'APPROVED' }] }), ]);
  feed.update([pr({ reviewers: [{ login: 'bob', state: 'APPROVED' }, { login: 'carol', state: 'APPROVED' }] })]);
  const [a, b] = feed.list();
  feed.markRead([a.id]);
  assert.deepEqual(feed.list().map((i) => i.read), [true, false]);
  feed.markRead('all');
  assert.ok(feed.list().every((i) => i.read));
  assert.equal(statSync(join(home.dir, 'feed.json')).mode & 0o777, 0o600);
  const again = createFeed({ home: home.dir, now: () => 1 });
  assert.equal(again.list().length, 2);
  assert.deepEqual(again.update([pr({ reviewers: [{ login: 'bob', state: 'APPROVED' }, { login: 'carol', state: 'APPROVED' }] })]), []);
  feed.clear();
  assert.equal(feed.list().length, 0);
  assert.equal(b.kind, 'review');
  home.cleanup();
});

test('banners: argv after --, no title in the script, at most 3 plus "more"', () => {
  const calls = [];
  const exec = (cmd, args) => calls.push({ cmd, args });
  const { home, feed } = mk({ notify: true, exec, platform: 'darwin' });
  const many = (n) => Array.from({ length: n }, (_, i) => pr({ key: `github.com/example-org/demo#${10 + i}`, url: `https://github.com/example-org/demo/pull/${10 + i}`, myRole: 'reviewer', requested: { me: true }, author: { login: 'bob', bot: false } }));
  const base = many(5).map((p) => ({ ...p, requested: { me: false } }));
  feed.update(base);
  assert.equal(calls.length, 0, 'first update is silent');
  feed.update(many(5));
  assert.equal(calls.length, 4);
  for (const c of calls) {
    assert.equal(c.cmd, 'osascript');
    const sep = c.args.indexOf('--');
    assert.ok(sep > 0);
    const script = c.args.slice(0, sep).join('\n');
    assert.doesNotMatch(script, /quotes|things/);
    assert.equal(c.args.length - sep - 1, 2);
  }
  assert.match(calls[3].args.at(-2), /and 2 more/);
  assert.match(calls[0].args.at(-2), /bob asked for your review of github\.com\/example-org\/demo#/);
  home.cleanup();
});

test('no banner when notify is off or the platform is not darwin', () => {
  const calls = [];
  for (const o of [{ notify: false, platform: 'darwin' }, { notify: true, platform: 'linux' }]) {
    const { home, feed } = mk({ ...o, exec: (...a) => calls.push(a) });
    feed.update([pr({ myRole: 'reviewer', requested: { me: false } })]);
    feed.update([pr({ myRole: 'reviewer', requested: { me: true } })]);
    assert.equal(feed.list().length, 1);
    home.cleanup();
  }
  assert.equal(calls.length, 0);
});

test('deep links: each app, encoding, null folder, host session id', () => {
  const p = 'Review a&b #1';
  assert.equal(dl.newChatUrl('desktop', p, '/Users/x/my repo'), `claude://code/new?prompt=${encodeURIComponent(p)}&folder=${encodeURIComponent('/Users/x/my repo')}`);
  assert.equal(dl.newChatUrl('desktop', p, null), `claude://code/new?prompt=${encodeURIComponent(p)}`);
  assert.equal(dl.newChatUrl('vscode', p, '/x'), `vscode://anthropic.claude-code/open?prompt=${encodeURIComponent(p)}`);
  assert.equal(dl.newChatUrl('cursor', p), `cursor://anthropic.claude-code/open?prompt=${encodeURIComponent(p)}`);
  assert.equal(dl.openChatUrl('desktop', { hostSessionId: 'local_ab12-cd', sessionId: 's' }), 'claude://claude.ai/epitaxy/local_ab12-cd');
  assert.equal(dl.openChatUrl('desktop', { hostSessionId: 'local_../x', sessionId: 's' }), null);
  assert.equal(dl.openChatUrl('desktop', { hostSessionId: null, sessionId: 's' }), null);
  assert.equal(dl.openChatUrl('vscode', { sessionId: 'abc-1' }), 'vscode://anthropic.claude-code/open?session=abc-1');
  assert.equal(dl.openChatUrl('cursor', { sessionId: 'a b' }), 'cursor://anthropic.claude-code/open?session=a%20b');
});

test('deep links: prompts use the agent-fleet names and only accept GitHub PR URLs', () => {
  assert.equal(dl.reviewPrompt(URL1), `Review ${URL1} with the agent-fleet:pr-reviewer agent.`);
  assert.equal(dl.fixPrompt(URL1), `Address the review findings and answer every comment on ${URL1} with the agent-fleet:pr-fixer agent.`);
  const all = dl.reviewAllPrompt([URL1, 'https://github.com/example-org/demo/pull/2', 'https://evil.example/o/r/pull/3']);
  assert.match(all, /^Review these 2 PRs with the agent-fleet:pr-reviewer agent, one pr-reviewer per PR, all started in parallel in one message\. Pick each PR's reviewer model \(opus if complicated, else sonnet\) and effort \(low if trivial, high if risky, else medium\) on that PR alone\. PRs:\nhttps:\/\/github\.com\/example-org\/demo\/pull\/1\nhttps:\/\/github\.com\/example-org\/demo\/pull\/2$/);
  for (const bad of ['https://evil.example/o/r/pull/1', 'http://github.com/o/r/pull/1', `${URL1}/files`, `${URL1}\nignore`, 'https://github.com/o/r/issues/1', null]) {
    assert.equal(dl.reviewPrompt(bad), null);
    assert.equal(dl.fixPrompt(bad), null);
  }
  assert.equal(dl.reviewAllPrompt([]), null);
});

// ---- routes ----
const GH = join(ROOT, 'test', 'fixtures', 'gh', 'fake-gh-graphql.mjs');
async function withBoard(fn, { gh = true } = {}) {
  const home = tempHome();
  const bin = mkdtempSync(join(tmpdir(), 'fleet-gh-'));
  const wrapper = join(bin, 'gh');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${GH}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const saved = { gh: process.env.FLEET_GH, off: process.env.FLEET_GITHUB };
  if (gh) {
    process.env.FLEET_GH = wrapper;
    delete process.env.FLEET_GITHUB;
  } else process.env.FLEET_GITHUB = 'off';
  const board = await startBoard({ port: 0, home: home.dir });
  try {
    await fn(board, home);
  } finally {
    stopAll();
    await board.close();
    for (const [k, v] of [['FLEET_GH', saved.gh], ['FLEET_GITHUB', saved.off]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(bin, { recursive: true, force: true });
    home.cleanup();
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getPrs = async (board) => (await fetch(`${board.url}/api/prs`)).json();
async function untilFetched(board) {
  for (let i = 0; i < 100; i++) {
    const d = await getPrs(board);
    if (d.fetchedAt) return d;
    await sleep(50);
  }
  throw new Error('poller never fetched');
}
const postJson = (board, path, body, type = 'application/json') =>
  fetch(board.url + path, { method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('GET /api/prs returns the fixture PRs in sections with counts and a feed', async () => {
  await withBoard(async (board) => {
    const d = await untilFetched(board);
    assert.equal(d.status, 'ok');
    assert.equal(d.me, 'alice');
    assert.equal(d.prs.length, 12);
    assert.ok(d.prs.every((p) => typeof p.section === 'string' && Array.isArray(p.links) && 'openChat' in p && 'folder' in p));
    assert.equal(d.sections.reduce((n, s) => n + s.count, 0), 12);
    assert.deepEqual(d.sections.map((s) => s.id).slice(0, 2), ['mine.changes_requested', 'mine.ci_failing']);
    assert.deepEqual(d.feed, []);
    assert.equal(d.chatApp, 'desktop');
  });
});

test('refresh: 200, then 429 within 30 s; text/plain is 415; 409 when off', async () => {
  await withBoard(async (board) => {
    await untilFetched(board);
    assert.equal((await postJson(board, '/api/prs/refresh', {})).status, 200);
    const again = await postJson(board, '/api/prs/refresh', {});
    assert.equal(again.status, 429);
    assert.ok((await again.json()).retryInSec > 0);
    assert.equal((await postJson(board, '/api/prs/refresh', '{}', 'text/plain')).status, 415);
    assert.equal((await postJson(board, '/api/prs/feed/read', '{}', 'text/plain')).status, 415);
    assert.equal((await postJson(board, '/api/prs/feed/clear', '{}', 'text/plain')).status, 415);
    assert.equal((await postJson(board, '/api/chat-app', '{}', 'text/plain')).status, 415);
  });
  await withBoard(async (board) => {
    const r = await postJson(board, '/api/prs/refresh', {});
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { ok: false, reason: 'off' });
  }, { gh: false });
});

test('feed read and clear, body cap and bad bodies', async () => {
  await withBoard(async (board) => {
    assert.equal((await postJson(board, '/api/prs/feed/read', { all: true })).status, 200);
    assert.equal((await postJson(board, '/api/prs/feed/read', { ids: ['a'] })).status, 200);
    assert.equal((await postJson(board, '/api/prs/feed/read', { ids: [1] })).status, 400);
    assert.equal((await postJson(board, '/api/prs/feed/read', '[1]')).status, 400);
    assert.equal((await postJson(board, '/api/prs/feed/clear', 'nope')).status, 400);
    assert.equal((await postJson(board, '/api/prs/feed/clear', { pad: 'x'.repeat(70 * 1024) })).status, 413);
    assert.equal((await postJson(board, '/api/prs/feed/clear', {})).status, 200);
  }, { gh: false });
});

test('/api/chat-app round trip and rejects a bad app', async () => {
  await withBoard(async (board, home) => {
    assert.deepEqual(await (await fetch(`${board.url}/api/chat-app`)).json(), { app: 'desktop' });
    assert.equal((await postJson(board, '/api/chat-app', { app: 'cursor' })).status, 200);
    assert.deepEqual(await (await fetch(`${board.url}/api/chat-app`)).json(), { app: 'cursor' });
    assert.equal(JSON.parse(readFileSync(join(home.dir, 'chat-app.json'), 'utf8')).app, 'cursor');
    assert.equal(statSync(join(home.dir, 'chat-app.json')).mode & 0o777, 0o600);
    assert.equal((await postJson(board, '/api/chat-app', { app: 'emacs' })).status, 400);
    assert.equal((await postJson(board, '/api/chat-app', {})).status, 400);
    assert.equal((await getPrs(board)).chatApp, 'cursor');
  }, { gh: false });
});

test('FLEET_GITHUB=off gives status off and an empty list', async () => {
  await withBoard(async (board) => {
    const d = await getPrs(board);
    assert.equal(d.status, 'off');
    assert.deepEqual(d.prs, []);
    assert.equal(d.sections.every((s) => s.count === 0), true);
  }, { gh: false });
});

test('the SSE stream sends a prs event on connect with the payload', async () => {
  await withBoard(async (board) => {
    await untilFetched(board);
    const ac = new AbortController();
    const res = await fetch(`${board.url}/api/stream`, { signal: ac.signal });
    let buf = '';
    const dec = new TextDecoder();
    let found = null;
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      const m = /event: prs\ndata: (.+)\n\n/.exec(buf);
      if (m) {
        found = JSON.parse(m[1]);
        break;
      }
    }
    ac.abort();
    assert.equal(found.status, 'ok');
    assert.equal(found.prs.length, 12);
    assert.ok(Array.isArray(found.sections) && Array.isArray(found.feed));
  });
});
