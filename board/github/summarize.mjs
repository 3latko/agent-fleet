// PR model: pure functions, no I/O. Input nodes are GraphQL PullRequest nodes (plus `host`, and
// `trailerCommits` for linked PRs); every field may be missing or null and is never trusted.
//
//   summarize(node, {me, config, now}) → PR
//   sectionFor(pr, {config, now})      → section id (see SECTIONS)
//
// PR: {key, host, repo, number, title, url, isDraft, state, createdAt, updatedAt,
//      author{login,bot}, labels[], size{additions,deletions,changedFiles}, isEpic,
//      headRef, headSha, baseRef, ciStatus, checks{failing,pending,passed,total}, mergeStatus,
//      unresolvedThreads, reviewers[{login,state}], requested{me,teams[org/slug],users[login]},
//      myRole, myReviewState, needsMyReview, isRereviewRequested, newCommitsSinceMyReview,
//      trailers[{oid,agentRun,agent,model}], section}

export const SECTIONS = [
  { id: 'mine.changes_requested', group: 'mine', title: 'Changes requested' },
  { id: 'mine.ci_failing', group: 'mine', title: 'CI failing' },
  { id: 'mine.conflicts', group: 'mine', title: 'Conflicts' },
  { id: 'mine.ready', group: 'mine', title: 'Ready to merge' },
  { id: 'mine.waiting', group: 'mine', title: 'Waiting for review', dim: true },
  { id: 'mine.drafts', group: 'mine', title: 'Drafts', folded: true },
  { id: 'review.direct', group: 'review', title: 'Direct to you' },
  { id: 'review.rereview', group: 'review', title: 'Re-review' },
  { id: 'review.team', group: 'review', title: 'Team' },
  { id: 'review.bots', group: 'review', title: 'From bots' },
  { id: 'review.team_stale', group: 'review', title: 'Team stale', folded: true },
  { id: 'review.do_not_merge', group: 'review', title: 'Do-not-merge' },
  { id: 'review.folded', group: 'review', title: 'Folded', folded: true },
  { id: 'other.reviewed', group: 'other', title: 'Reviewed' },
  { id: 'other.involved', group: 'other', title: 'Involved' },
];

const DAY_MS = 86400000;
const lc = (s) => (typeof s === 'string' ? s.toLowerCase() : '');
const arr = (x) => (Array.isArray(x) ? x : []);
const nodesOf = (conn) => arr(conn?.nodes).filter(Boolean);
const ms = (t) => {
  if (t instanceof Date) return t.getTime();
  if (typeof t === 'number') return t;
  const p = Date.parse(t);
  return Number.isNaN(p) ? 0 : p;
};

// A deleted user (null author) counts as a bot.
export function isBot(actor, config) {
  if (!actor) return true;
  const login = actor.login;
  if (typeof login !== 'string' || !login) return true;
  if (actor.__typename === 'Bot') return true;
  if (/\[bot\]$/i.test(login)) return true;
  return arr(config?.github?.ignoreLogins).some((l) => lc(l) === lc(login));
}

// Effective review state per reviewer login (key lowercased). Reviews are walked oldest first;
// PENDING is ignored; COMMENTED only counts when nothing decisive exists. The latest
// APPROVED / CHANGES_REQUESTED / DISMISSED wins, and DISMISSED clears an earlier decision.
function effectiveReviews(node, config) {
  const sorted = nodesOf(node?.reviews)
    .map((r, i) => ({ r, i }))
    .sort((a, b) => ms(a.r.submittedAt) - ms(b.r.submittedAt) || a.i - b.i)
    .map((x) => x.r);
  const by = new Map();
  for (const r of sorted) {
    const login = r.author?.login;
    if (!login || r.state === 'PENDING') continue;
    const e = by.get(lc(login)) || { login, actor: r.author, state: null, commented: false, last: null };
    if (r.state === 'COMMENTED') e.commented = true;
    else e.state = r.state;
    e.last = r; // latest non-pending review
    by.set(lc(login), e);
  }
  for (const e of by.values()) e.effective = e.state || (e.commented ? 'COMMENTED' : null);
  return by;
}

// CI from the last commit's rollup. Latest CheckRun per name (an unfinished run is the latest);
// latest StatusContext per context. CANCELLED, NEUTRAL and SKIPPED count as passed: a cancelled run
// is normally a superseded one, and a real problem shows up as another failing run.
export function ciOf(node) {
  const rollup = nodesOf(node?.commits)[0]?.commit?.statusCheckRollup;
  const contexts = rollup?.contexts;
  const list = nodesOf(contexts);
  const runs = new Map();
  const statuses = new Map();
  for (const c of list) {
    if (c.__typename === 'StatusContext' || (c.context && !c.name)) {
      const k = c.context || '';
      const prev = statuses.get(k);
      if (!prev || ms(c.createdAt) >= ms(prev.createdAt)) statuses.set(k, c);
    } else {
      const k = c.name || '';
      const done = (x) => (x.status ? x.status === 'COMPLETED' : !!x.conclusion);
      const prev = runs.get(k);
      let take = !prev;
      if (prev) {
        if (!done(prev)) take = !done(c) && ms(c.completedAt) >= ms(prev.completedAt);
        else take = !done(c) || ms(c.completedAt) >= ms(prev.completedAt);
      }
      if (take) runs.set(k, c);
    }
  }
  const checks = { failing: 0, pending: 0, passed: 0, total: 0 };
  for (const c of runs.values()) {
    checks.total++;
    const done = c.status ? c.status === 'COMPLETED' : !!c.conclusion;
    if (!done) checks.pending++;
    else if (['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE'].includes(c.conclusion)) checks.failing++;
    else checks.passed++;
  }
  for (const c of statuses.values()) {
    checks.total++;
    if (c.state === 'FAILURE' || c.state === 'ERROR') checks.failing++;
    else if (c.state === 'PENDING' || c.state === 'EXPECTED') checks.pending++;
    else if (c.state === 'SUCCESS') checks.passed++;
    else checks.pending++;
  }
  const truncated = !!(contexts?.pageInfo?.hasNextPage || (contexts?.totalCount ?? 0) > list.length);
  let status;
  if (checks.failing) status = 'failing';
  else if (checks.pending || truncated) status = 'pending';
  else if (checks.total) status = 'passing';
  else status = 'none';
  if (!contexts && rollup?.state) {
    // No contexts at all: fall back to the rollup state.
    if (rollup.state === 'FAILURE' || rollup.state === 'ERROR') status = 'failing';
    else if (rollup.state === 'PENDING' || rollup.state === 'EXPECTED') status = 'pending';
    else if (rollup.state === 'SUCCESS') status = 'passing';
  }
  return { status, checks, truncated };
}

const unresolvedOf = (node) => nodesOf(node?.reviewThreads).filter((t) => t.isResolved === false).length;

// Merge status, first rule that matches. `reviewDecision` wins over the per-reviewer rule wherever
// it is set. Your own review counts here (the reviewer agent posts as you).
//   1. merged / closed (from `state`)
//   2. conflicts: mergeable CONFLICTING or mergeStateStatus DIRTY
//   3. draft: blocked if CI failing, behind if BEHIND, else draft
//   4. changes_requested: reviewDecision CHANGES_REQUESTED, or (reviewDecision null) any effective
//      CHANGES_REQUESTED
//   5. behind
//   6. blocked: CI failing
//   7. unresolved_threads: any unresolved review thread (the reviewThreads improvement)
//   8. clean (CLEAN, HAS_HOOKS, or UNSTABLE with nothing failing): ready if approved, else
//      needs_approval. Approved = reviewDecision APPROVED; with null reviewDecision, at least one
//      effective APPROVED and no CHANGES_REQUESTED
//   9. BLOCKED: needs_approval if not approved, else blocked. UNSTABLE with a failing check is
//      already `blocked` by rule 6, so UNSTABLE reaches here only as a defensive default
//  10. pending: UNKNOWN or anything else
export function mergeStatusOf(node, ctx = {}) {
  const state = node?.state;
  if (state === 'MERGED') return 'merged';
  if (state === 'CLOSED') return 'closed';
  if (node?.mergeable === 'CONFLICTING' || node?.mergeStateStatus === 'DIRTY') return 'conflicts';
  const ci = ciOf(node).status;
  const mss = node?.mergeStateStatus;
  if (node?.isDraft) {
    if (ci === 'failing') return 'blocked';
    if (mss === 'BEHIND') return 'behind';
    return 'draft';
  }
  const states = [...effectiveReviews(node, ctx.config).values()].map((e) => e.effective);
  const decision = node?.reviewDecision ?? null;
  if (decision === 'CHANGES_REQUESTED' || (decision === null && states.includes('CHANGES_REQUESTED'))) {
    return 'changes_requested';
  }
  if (mss === 'BEHIND') return 'behind';
  if (ci === 'failing') return 'blocked';
  if (unresolvedOf(node) > 0) return 'unresolved_threads';
  const approved =
    decision !== null ? decision === 'APPROVED' : states.includes('APPROVED') && !states.includes('CHANGES_REQUESTED');
  if (mss === 'CLEAN' || mss === 'HAS_HOOKS' || mss === 'UNSTABLE') {
    return approved ? 'ready' : 'needs_approval';
  }
  if (mss === 'BLOCKED') return approved ? 'blocked' : 'needs_approval';
  return 'pending';
}

// Only the trailer block counts: the last paragraph of a message that has a body.
export function parseTrailers(message) {
  if (typeof message !== 'string') return null;
  const paras = message.replace(/\r\n/g, '\n').trim().split(/\n[ \t]*\n/);
  if (paras.length < 2) return null;
  const out = {};
  for (const line of paras[paras.length - 1].split('\n')) {
    const m = /^(Agent-Run|Agent|Model):[ \t]*(\S.*?)\s*$/.exec(line);
    if (!m) continue;
    out[m[1] === 'Agent-Run' ? 'agentRun' : m[1] === 'Agent' ? 'agent' : 'model'] = m[2];
  }
  return Object.keys(out).length ? { agentRun: null, agent: null, model: null, ...out } : null;
}

function trailersOf(node) {
  const out = [];
  for (const n of nodesOf(node?.trailerCommits)) {
    const t = parseTrailers(n.commit?.message);
    if (t) out.push({ oid: n.commit?.oid ?? null, ...t });
  }
  return out;
}

export function summarize(node, { me, config, now } = {}) {
  node = node || {};
  const host = node.host || 'github.com';
  const repo = node.repository?.nameWithOwner || '';
  const number = node.number ?? null;
  const authorLogin = node.author?.login ?? null;
  const mine = !!me && lc(authorLogin) === lc(me);
  const labels = nodesOf(node.labels).map((l) => l.name).filter(Boolean);

  const requested = { me: false, teams: [], users: [] };
  for (const r of nodesOf(node.reviewRequests)) {
    const rr = r.requestedReviewer;
    if (!rr) continue;
    if (rr.__typename === 'Team') {
      if (rr.slug) requested.teams.push(rr.organization?.login ? `${rr.organization.login}/${rr.slug}` : rr.slug);
    } else if (rr.login) {
      if (me && lc(rr.login) === lc(me)) {
        if (rr.__typename === 'User') requested.me = true;
      } else requested.users.push(rr.login);
    }
  }

  const eff = effectiveReviews(node, config);
  const mineReview = me ? eff.get(lc(me)) : null;
  const reviewers = [...eff.values()]
    .filter((e) => e.effective && lc(e.login) !== lc(me) && lc(e.login) !== lc(authorLogin) && !isBot(e.actor, config))
    .map((e) => ({ login: e.login, state: e.effective }));
  const reviewedByMe = !!mineReview;
  const isOpen = (node.state ?? 'OPEN') === 'OPEN';
  const ci = ciOf(node);

  const pr = {
    key: `${host}/${repo}#${number}`,
    host,
    repo,
    number,
    title: node.title ?? '',
    url: node.url ?? '',
    isDraft: !!node.isDraft,
    state: node.state ?? 'OPEN',
    createdAt: node.createdAt ?? null,
    updatedAt: node.updatedAt ?? null,
    author: { login: authorLogin, bot: isBot(node.author, config) },
    labels,
    size: {
      additions: node.additions ?? 0,
      deletions: node.deletions ?? 0,
      changedFiles: node.changedFiles ?? 0,
    },
    isEpic: labels.some((l) => /do.?not.?merge/i.test(l)),
    headRef: node.headRefName ?? null,
    headSha: node.headRefOid ?? null,
    baseRef: node.baseRefName ?? null,
    ciStatus: ci.status,
    checks: ci.checks,
    mergeStatus: mergeStatusOf(node, { me, config }),
    unresolvedThreads: unresolvedOf(node),
    reviewers,
    requested,
    myRole: mine ? 'author' : requested.me || reviewedByMe ? 'reviewer' : 'involved',
    myReviewState: mineReview?.effective ?? null,
    needsMyReview: requested.me && !mine && !node.isDraft && isOpen,
    isRereviewRequested: requested.me && reviewedByMe,
    newCommitsSinceMyReview: !!(
      reviewedByMe &&
      !mine &&
      mineReview.last?.commit?.oid &&
      node.headRefOid &&
      mineReview.last.commit.oid !== node.headRefOid
    ),
    trailers: trailersOf(node),
    section: null,
  };
  pr.section = sectionFor(pr, { config, now });
  return pr;
}

// Section, first rule that matches.
//   My PR:
//     1. draft → mine.drafts
//     2. epic (do-not-merge, not a draft) → mine.waiting: it is held on purpose, so it must not
//        show as ready or as needing action, whatever its merge status
//     3. changes_requested → mine.changes_requested
//     4. CI failing (ciStatus failing or mergeStatus blocked on CI) → mine.ci_failing
//     5. conflicts → mine.conflicts
//     6. ready → mine.ready
//     7. anything else (including closed/merged) → mine.waiting
//   Someone else's PR:
//     1. closed or merged → review.folded (checked first so a stale epic doesn't linger)
//     2. epic → review.do_not_merge
//     3. bot author + direct or re-request to me → review.bots
//     4. re-review request → review.rereview
//     5. direct request → review.direct
//     6. team request → review.team_stale if stale (updatedAt older than staleDays) or conflicts,
//        else review.team
//     Rules 3–6 become review.folded when the PR is a draft.
//     7. I reviewed it, no new request → other.reviewed
//     8. otherwise → other.involved
export function sectionFor(pr, { config, now } = {}) {
  const status = pr.mergeStatus;
  // Closed and merged PRs (only linked PRs can be, since the searches are is:open) fold away,
  // mine included.
  if (pr.state === 'CLOSED' || pr.state === 'MERGED') return 'review.folded';
  if (pr.myRole === 'author') {
    if (pr.isDraft) return 'mine.drafts';
    if (pr.isEpic) return 'mine.waiting';
    if (status === 'changes_requested') return 'mine.changes_requested';
    if (pr.ciStatus === 'failing' && status !== 'conflicts') return 'mine.ci_failing';
    if (status === 'conflicts') return 'mine.conflicts';
    if (status === 'ready') return 'mine.ready';
    return 'mine.waiting';
  }
  if (pr.isEpic) return 'review.do_not_merge';
  let id = null;
  if (pr.requested?.me) {
    id = pr.author?.bot ? 'review.bots' : pr.isRereviewRequested ? 'review.rereview' : 'review.direct';
  } else if (arr(pr.requested?.teams).length) {
    const staleDays = config?.github?.staleDays ?? 14;
    const age = ms(now ?? Date.now()) - ms(pr.updatedAt);
    id = age > staleDays * DAY_MS || status === 'conflicts' ? 'review.team_stale' : 'review.team';
  }
  if (id) return pr.isDraft ? 'review.folded' : id;
  if (pr.myReviewState) return 'other.reviewed';
  return 'other.involved';
}
