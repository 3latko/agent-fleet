import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  summarize, sectionFor, SECTIONS, isBot, ciOf, mergeStatusOf, parseTrailers,
} from '../board/github/summarize.mjs';

const ME = 'me-user';
const NOW = Date.parse('2026-12-18T12:00:00Z');
const config = { github: { staleDays: 14, ignoreLogins: ['ci-helper'] } };
const user = (login) => ({ __typename: 'User', login });
const run = (name, conclusion, extra = {}) => ({
  __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, completedAt: '2026-12-18T10:00:00Z', ...extra,
});
const rollup = (nodes, extra = {}) => ({
  commits: { nodes: [{ commit: { oid: 'h1', statusCheckRollup: { state: 'SUCCESS', contexts: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes, ...extra } } } }] },
});
const review = (login, state, t, oid = 'h1') => ({ author: user(login), state, submittedAt: t, commit: { oid } });
const node = (o = {}) => ({
  host: 'github.com', number: 12, title: 'T', url: 'https://github.com/example-org/demo/pull/12',
  isDraft: false, state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z',
  author: user('alice'), repository: { nameWithOwner: 'example-org/demo' },
  headRefName: 'feat', headRefOid: 'h1', baseRefName: 'main',
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null,
  additions: 3, deletions: 1, changedFiles: 2,
  labels: { nodes: [] }, reviewRequests: { nodes: [] }, reviews: { nodes: [] },
  reviewThreads: { totalCount: 0, nodes: [] },
  ...rollup([run('build', 'SUCCESS')]),
  ...o,
});
const sum = (o, extra) => summarize(node(o), { me: ME, config, now: NOW, ...extra });
const ms = (o) => mergeStatusOf(node(o), { me: ME, config });
const approved = [review('bob', 'APPROVED', '2026-12-17T01:00:00Z')];

test('summary fields and key', () => {
  const pr = sum({});
  assert.equal(pr.key, 'github.com/example-org/demo#12');
  assert.equal(pr.repo, 'example-org/demo');
  assert.deepEqual(pr.size, { additions: 3, deletions: 1, changedFiles: 2 });
  assert.equal(pr.headSha, 'h1');
  assert.equal(pr.baseRef, 'main');
  assert.deepEqual(pr.author, { login: 'alice', bot: false });
  assert.equal(pr.myRole, 'involved');
});

test('isEpic from labels', () => {
  assert.equal(sum({ labels: { nodes: [{ name: 'Do Not Merge' }] } }).isEpic, true);
  assert.equal(sum({ labels: { nodes: [{ name: 'do-not-merge' }] } }).isEpic, true);
  assert.equal(sum({ labels: { nodes: [{ name: 'bug' }] } }).isEpic, false);
});

// merge status ladder
test('merge: merged and closed win over everything', () => {
  assert.equal(ms({ state: 'MERGED', mergeable: 'CONFLICTING' }), 'merged');
  assert.equal(ms({ state: 'CLOSED', isDraft: true }), 'closed');
});
test('merge: conflicts beats draft and changes requested', () => {
  assert.equal(ms({ mergeable: 'CONFLICTING', isDraft: true }), 'conflicts');
  assert.equal(ms({ mergeStateStatus: 'DIRTY', reviewDecision: 'CHANGES_REQUESTED' }), 'conflicts');
});
test('merge: draft variants', () => {
  assert.equal(ms({ isDraft: true }), 'draft');
  assert.equal(ms({ isDraft: true, mergeStateStatus: 'BEHIND' }), 'behind');
  assert.equal(ms({ isDraft: true, mergeStateStatus: 'BEHIND', ...rollup([run('b', 'FAILURE')]) }), 'blocked');
  assert.equal(ms({ isDraft: true, reviewDecision: 'CHANGES_REQUESTED' }), 'draft');
});
test('merge: changes_requested beats behind and failing CI', () => {
  assert.equal(ms({ reviewDecision: 'CHANGES_REQUESTED', mergeStateStatus: 'BEHIND', ...rollup([run('b', 'FAILURE')]) }), 'changes_requested');
});
test('merge: behind beats failing CI', () => {
  assert.equal(ms({ mergeStateStatus: 'BEHIND', ...rollup([run('b', 'FAILURE')]) }), 'behind');
});
test('merge: failing CI blocks', () => {
  assert.equal(ms(rollup([run('b', 'TIMED_OUT')])), 'blocked');
});
test('merge: unresolved threads beat ready', () => {
  const o = { reviewDecision: 'APPROVED', reviewThreads: { totalCount: 2, nodes: [{ isResolved: true }, { isResolved: false }] } };
  assert.equal(ms(o), 'unresolved_threads');
  assert.equal(sum(o).unresolvedThreads, 1);
});
test('merge: failing CI beats unresolved threads', () => {
  assert.equal(ms({ reviewThreads: { nodes: [{ isResolved: false }] }, ...rollup([run('b', 'FAILURE')]) }), 'blocked');
});
test('merge: clean approved is ready, otherwise needs_approval', () => {
  assert.equal(ms({ reviewDecision: 'APPROVED' }), 'ready');
  assert.equal(ms({ reviewDecision: 'REVIEW_REQUIRED' }), 'needs_approval');
  assert.equal(ms({ mergeStateStatus: 'HAS_HOOKS', reviewDecision: 'APPROVED' }), 'ready');
  assert.equal(ms({}), 'needs_approval');
});
test('merge: UNSTABLE with nothing failing is clean', () => {
  assert.equal(ms({ mergeStateStatus: 'UNSTABLE', reviewDecision: 'APPROVED' }), 'ready');
});
test('merge: BLOCKED maps by approval', () => {
  assert.equal(ms({ mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }), 'needs_approval');
  assert.equal(ms({ mergeStateStatus: 'BLOCKED', reviewDecision: 'APPROVED' }), 'blocked');
});
test('merge: UNKNOWN and missing fields are pending', () => {
  assert.equal(ms({ mergeStateStatus: 'UNKNOWN' }), 'pending');
  assert.equal(ms({ mergeStateStatus: undefined, mergeable: undefined }), 'pending');
});
test('merge: reviewDecision overrides per-reviewer rule', () => {
  const rs = { nodes: [review('bob', 'CHANGES_REQUESTED', '2026-12-17T01:00:00Z')] };
  assert.equal(ms({ reviews: rs, reviewDecision: 'APPROVED' }), 'ready');
  assert.equal(ms({ reviews: rs }), 'changes_requested');
  const ap = { nodes: approved };
  assert.equal(ms({ reviews: ap, reviewDecision: 'REVIEW_REQUIRED' }), 'needs_approval');
  assert.equal(ms({ reviews: ap }), 'ready');
});
test('merge: my own review counts', () => {
  assert.equal(ms({ reviews: { nodes: [review(ME, 'CHANGES_REQUESTED', '2026-12-17T01:00:00Z')] } }), 'changes_requested');
  assert.equal(ms({ reviews: { nodes: [review(ME, 'APPROVED', '2026-12-17T01:00:00Z')] } }), 'ready');
});

// effective review state
test('review: approved then dismissed is not approved', () => {
  const rs = { nodes: [review('bob', 'APPROVED', '2026-12-16T00:00:00Z'), review('bob', 'DISMISSED', '2026-12-17T00:00:00Z')] };
  assert.equal(ms({ reviews: rs }), 'needs_approval');
  assert.deepEqual(sum({ reviews: rs }).reviewers, [{ login: 'bob', state: 'DISMISSED' }]);
});
test('review: only commented is COMMENTED', () => {
  const rs = { nodes: [review('bob', 'COMMENTED', '2026-12-16T00:00:00Z')] };
  assert.deepEqual(sum({ reviews: rs }).reviewers, [{ login: 'bob', state: 'COMMENTED' }]);
});
test('review: changes requested then approved is approved; comment after does not clear', () => {
  const rs = { nodes: [
    review('bob', 'CHANGES_REQUESTED', '2026-12-15T00:00:00Z'),
    review('bob', 'APPROVED', '2026-12-16T00:00:00Z'),
    review('bob', 'COMMENTED', '2026-12-17T00:00:00Z'),
  ] };
  assert.deepEqual(sum({ reviews: rs }).reviewers, [{ login: 'bob', state: 'APPROVED' }]);
  assert.equal(ms({ reviews: rs }), 'ready');
});
test('review: pending reviews are ignored and order does not depend on array order', () => {
  const rs = { nodes: [
    review('bob', 'APPROVED', '2026-12-17T00:00:00Z'),
    review('bob', 'CHANGES_REQUESTED', '2026-12-16T00:00:00Z'),
    review('carol', 'PENDING', '2026-12-17T00:00:00Z'),
  ] };
  assert.deepEqual(sum({ reviews: rs }).reviewers, [{ login: 'bob', state: 'APPROVED' }]);
});
test('reviewers exclude me, bots and the author; my review is kept in myReviewState', () => {
  const rs = { nodes: [
    review(ME, 'APPROVED', '2026-12-17T00:00:00Z'),
    { author: { __typename: 'Bot', login: 'copilot' }, state: 'COMMENTED', submittedAt: '2026-12-17T00:00:00Z' },
    review('dep[bot]', 'COMMENTED', '2026-12-17T00:00:00Z'),
    review('ci-helper', 'COMMENTED', '2026-12-17T00:00:00Z'),
    { author: null, state: 'COMMENTED', submittedAt: '2026-12-17T00:00:00Z' },
    review('alice', 'COMMENTED', '2026-12-17T00:00:00Z'),
    review('bob', 'APPROVED', '2026-12-17T00:00:00Z'),
  ] };
  const pr = sum({ reviews: rs });
  assert.deepEqual(pr.reviewers, [{ login: 'bob', state: 'APPROVED' }]);
  assert.equal(pr.myReviewState, 'APPROVED');
});

// bots
test('bots: typename, suffix, null author, ignoreLogins', () => {
  assert.equal(isBot({ __typename: 'Bot', login: 'renovate' }, config), true);
  assert.equal(isBot(user('dependabot[bot]'), config), true);
  assert.equal(isBot(null, config), true);
  assert.equal(isBot(user('ci-helper'), config), true);
  assert.equal(isBot(user('CI-Helper'), config), true);
  assert.equal(isBot(user('alice'), config), false);
  assert.equal(isBot(user('alice'), undefined), false);
  assert.equal(sum({ author: null }).author.bot, true);
});

// CI
test('ci: latest run per name wins', () => {
  const r = ciOf(node(rollup([
    run('build', 'FAILURE', { completedAt: '2026-12-18T09:00:00Z' }),
    run('build', 'SUCCESS', { completedAt: '2026-12-18T10:00:00Z' }),
    run('lint', 'SUCCESS'),
  ])));
  assert.equal(r.status, 'passing');
  assert.deepEqual(r.checks, { failing: 0, pending: 0, passed: 2, total: 2 });
});
test('ci: an unfinished rerun is the latest', () => {
  const r = ciOf(node(rollup([
    run('build', 'FAILURE'),
    { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null, completedAt: null },
  ])));
  assert.equal(r.status, 'pending');
  assert.equal(r.checks.failing, 0);
});
test('ci: failing conclusions, and cancelled/neutral/skipped pass', () => {
  for (const c of ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']) assert.equal(ciOf(node(rollup([run('a', c)]))).status, 'failing');
  for (const c of ['CANCELLED', 'NEUTRAL', 'SKIPPED', 'SUCCESS']) assert.equal(ciOf(node(rollup([run('a', c)]))).status, 'passing');
});
test('ci: failing beats pending', () => {
  const r = ciOf(node(rollup([run('a', 'FAILURE'), { __typename: 'CheckRun', name: 'b', status: 'QUEUED' }])));
  assert.equal(r.status, 'failing');
});
test('ci: truncated list is at least pending, but failing stays failing', () => {
  assert.equal(ciOf(node(rollup([run('a', 'SUCCESS')], { pageInfo: { hasNextPage: true } }))).status, 'pending');
  assert.equal(ciOf(node(rollup([run('a', 'SUCCESS')], { totalCount: 150 }))).status, 'pending');
  assert.equal(ciOf(node(rollup([run('a', 'FAILURE')], { totalCount: 150 }))).status, 'failing');
});
test('ci: StatusContext states', () => {
  const sc = (context, state) => ({ __typename: 'StatusContext', context, state, createdAt: '2026-12-18T09:00:00Z' });
  assert.equal(ciOf(node(rollup([sc('x', 'FAILURE')]))).status, 'failing');
  assert.equal(ciOf(node(rollup([sc('x', 'ERROR')]))).status, 'failing');
  assert.equal(ciOf(node(rollup([sc('x', 'PENDING')]))).status, 'pending');
  assert.equal(ciOf(node(rollup([sc('x', 'EXPECTED')]))).status, 'pending');
  assert.equal(ciOf(node(rollup([sc('x', 'SUCCESS')]))).status, 'passing');
  const latest = ciOf(node(rollup([
    { ...sc('x', 'FAILURE'), createdAt: '2026-12-18T08:00:00Z' },
    { ...sc('x', 'SUCCESS'), createdAt: '2026-12-18T09:00:00Z' },
  ])));
  assert.equal(latest.status, 'passing');
});
test('ci: none without checks or commits', () => {
  assert.equal(ciOf(node(rollup([]))).status, 'none');
  assert.equal(ciOf(node({ commits: null })).status, 'none');
  assert.equal(ciOf({}).status, 'none');
});

// trailers
test('trailers: only the last paragraph counts', () => {
  assert.deepEqual(parseTrailers('feat: x\n\nAgent: nope\n\nAgent-Run: r1\nAgent: builder\nModel: sonnet\nCo-Authored-By: X <x@example.com>'),
    { agentRun: 'r1', agent: 'builder', model: 'sonnet' });
  assert.equal(parseTrailers('feat: x\n\nAgent-Run: r1\n\nbody text only'), null);
  assert.equal(parseTrailers('Agent-Run: r1'), null);
  assert.equal(parseTrailers(null), null);
});
test('trailers: several commits, only those with trailers', () => {
  const pr = sum({ trailerCommits: { nodes: [
    { commit: { oid: 'a', message: 'one\n\nAgent-Run: r1\nModel: opus' } },
    { commit: { oid: 'b', message: 'two' } },
    { commit: { oid: 'c', message: 'three\n\nbody\n\nAgent-Run: r2\nAgent: pr-fixer' } },
  ] } });
  assert.deepEqual(pr.trailers, [
    { oid: 'a', agentRun: 'r1', agent: null, model: 'opus' },
    { oid: 'c', agentRun: 'r2', agent: 'pr-fixer', model: null },
  ]);
  assert.deepEqual(sum({}).trailers, []);
});

// my review fields
test('requested and my review fields', () => {
  const requested = { nodes: [
    { requestedReviewer: user(ME) },
    { requestedReviewer: user('dave') },
    { requestedReviewer: { __typename: 'Team', slug: 'ios', organization: { login: 'example-org' } } },
    { requestedReviewer: null },
  ] };
  const pr = sum({ reviewRequests: requested });
  assert.deepEqual(pr.requested, { me: true, teams: ['example-org/ios'], users: ['dave'] });
  assert.equal(pr.needsMyReview, true);
  assert.equal(pr.isRereviewRequested, false);
  assert.equal(pr.myRole, 'reviewer');
  assert.equal(sum({ reviewRequests: requested, isDraft: true }).needsMyReview, false);
  assert.equal(sum({ reviewRequests: requested, state: 'CLOSED' }).needsMyReview, false);
  assert.equal(sum({ reviewRequests: requested, author: user(ME) }).needsMyReview, false);
});
test('re-request and new commits since my review', () => {
  const rs = { nodes: [review(ME, 'COMMENTED', '2026-12-16T00:00:00Z', 'old')] };
  const pr = sum({ reviews: rs, reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } });
  assert.equal(pr.isRereviewRequested, true);
  assert.equal(pr.newCommitsSinceMyReview, true);
  assert.equal(pr.myReviewState, 'COMMENTED');
  assert.equal(sum({ reviews: { nodes: [review(ME, 'APPROVED', '2026-12-16T00:00:00Z', 'h1')] } }).newCommitsSinceMyReview, false);
  assert.equal(sum({ author: user(ME), reviews: rs }).newCommitsSinceMyReview, false);
  assert.equal(sum({}).newCommitsSinceMyReview, false);
});

// sections
const sec = (o, extra) => sum(o, extra).section;
const mineO = { author: user(ME) };
const reqMe = { reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } };
const reqTeam = { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'Team', slug: 't', organization: { login: 'example-org' } } }] } };
test('section: mine.*', () => {
  assert.equal(sec({ ...mineO, isDraft: true }), 'mine.drafts');
  assert.equal(sec({ ...mineO, reviewDecision: 'CHANGES_REQUESTED' }), 'mine.changes_requested');
  assert.equal(sec({ ...mineO, ...rollup([run('b', 'FAILURE')]) }), 'mine.ci_failing');
  assert.equal(sec({ ...mineO, mergeable: 'CONFLICTING' }), 'mine.conflicts');
  assert.equal(sec({ ...mineO, reviewDecision: 'APPROVED' }), 'mine.ready');
  assert.equal(sec({ ...mineO }), 'mine.waiting');
});
test('section: mine epic that is not a draft waits, even when approved', () => {
  assert.equal(sec({ ...mineO, reviewDecision: 'APPROVED', labels: { nodes: [{ name: 'do not merge' }] } }), 'mine.waiting');
  assert.equal(sec({ ...mineO, isDraft: true, labels: { nodes: [{ name: 'do not merge' }] } }), 'mine.drafts');
});
test('section: review.direct, rereview, bots', () => {
  assert.equal(sec(reqMe), 'review.direct');
  assert.equal(sec({ ...reqMe, reviews: { nodes: [review(ME, 'APPROVED', '2026-12-16T00:00:00Z')] } }), 'review.rereview');
  assert.equal(sec({ ...reqMe, author: { __typename: 'Bot', login: 'renovate' } }), 'review.bots');
  assert.equal(sec({ ...reqMe, author: null }), 'review.bots');
});
test('section: team and team_stale', () => {
  assert.equal(sec(reqTeam), 'review.team');
  assert.equal(sec({ ...reqTeam, updatedAt: '2026-11-01T00:00:00Z' }), 'review.team_stale');
  assert.equal(sec({ ...reqTeam, mergeable: 'CONFLICTING' }), 'review.team_stale');
  assert.equal(sec({ ...reqTeam, updatedAt: '2026-11-01T00:00:00Z' }, { config: { github: { staleDays: 90 } } }), 'review.team');
});
test('section: do-not-merge, folded drafts and closed', () => {
  assert.equal(sec({ ...reqMe, labels: { nodes: [{ name: 'DO NOT MERGE' }] } }), 'review.do_not_merge');
  assert.equal(sec({ ...reqMe, isDraft: true }), 'review.folded');
  assert.equal(sec({ ...reqTeam, isDraft: true }), 'review.folded');
  assert.equal(sec({ ...reqMe, state: 'MERGED' }), 'review.folded');
});
test('section: other.reviewed and other.involved', () => {
  assert.equal(sec({ reviews: { nodes: [review(ME, 'APPROVED', '2026-12-16T00:00:00Z')] } }), 'other.reviewed');
  assert.equal(sec({ isDraft: true, reviews: { nodes: [review(ME, 'COMMENTED', '2026-12-16T00:00:00Z')] } }), 'other.reviewed');
  assert.equal(sec({}), 'other.involved');
});
test('SECTIONS is ordered and covers every section id', () => {
  const ids = SECTIONS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 15);
  assert.equal(SECTIONS.find((s) => s.id === 'mine.waiting').dim, true);
  assert.equal(SECTIONS.find((s) => s.id === 'mine.drafts').folded, true);
  assert.equal(SECTIONS.find((s) => s.id === 'review.team_stale').folded, true);
});

// robustness
test('missing and null fields do not throw', () => {
  for (const n of [{}, null, undefined, { author: null, labels: null, reviews: { nodes: [null, { author: null }] },
    reviewRequests: { nodes: [{}] }, reviewThreads: null, commits: { nodes: [{ commit: null }] }, trailerCommits: { nodes: [{}] } }]) {
    const pr = summarize(n, { me: ME, config: undefined, now: NOW });
    assert.equal(typeof pr.section, 'string');
    assert.ok(SECTIONS.some((s) => s.id === pr.section));
  }
  assert.doesNotThrow(() => summarize(node(), {}));
});

test('section: my own merged or closed PR folds away instead of waiting', () => {
  const mine = { author: { __typename: 'User', login: 'alice' } };
  for (const state of ['MERGED', 'CLOSED']) {
    const pr = summarize(node({ ...mine, state }), { me: 'alice', config: {} });
    assert.equal(pr.myRole, 'author');
    assert.equal(pr.section, 'review.folded');
  }
});
