// GraphQL query builders for the PR poller. Queries only; the board never mutates GitHub (PLAN D15).

export const MAX_BATCH = 10;

export const SEARCHES = {
  mine: 'is:pr is:open author:@me',
  requested: 'is:pr is:open review-requested:@me',
  reviewed: 'is:pr is:open reviewed-by:@me -author:@me',
  involves: 'is:pr is:open involves:@me',
};

const RATE_LIMIT = 'rateLimit { remaining resetAt cost }';

export const SEARCH_QUERY = `query {
  viewer { login }
  ${RATE_LIMIT}
${Object.entries(SEARCHES)
  .map(
    ([alias, q]) =>
      `  ${alias}: search(type: ISSUE, first: 50, query: ${JSON.stringify(q)}) {
    nodes { ... on PullRequest { url number repository { nameWithOwner } updatedAt } }
  }`,
  )
  .join('\n')}
}`;

// The node shape shared with board/github/summarize.mjs. Do not rename fields.
export const PR_FIELDS = `fragment PrFields on PullRequest {
  number
  title
  url
  isDraft
  state
  createdAt
  updatedAt
  author { __typename login }
  repository { nameWithOwner }
  headRefName
  headRefOid
  baseRefName
  mergeable
  mergeStateStatus
  reviewDecision
  additions
  deletions
  changedFiles
  labels(first: 20) { nodes { name } }
  reviewRequests(first: 30) {
    nodes {
      requestedReviewer {
        __typename
        ... on User { login }
        ... on Bot { login }
        ... on Team { slug organization { login } }
      }
    }
  }
  reviews(last: 50) {
    nodes { author { __typename login } state submittedAt commit { oid } }
  }
  reviewThreads(first: 100) { totalCount nodes { isResolved } }
  commits(last: 1) {
    nodes {
      commit {
        oid
        committedDate
        statusCheckRollup {
          state
          contexts(first: 100) {
            totalCount
            pageInfo { hasNextPage }
            nodes {
              __typename
              ... on CheckRun { name status conclusion completedAt }
              ... on StatusContext { context state createdAt }
            }
          }
        }
      }
    }
  }
}`;

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

function checkRef(ref) {
  const { owner, name, number } = ref || {};
  if (typeof owner !== 'string' || !NAME_RE.test(owner)) throw new Error(`invalid owner: ${JSON.stringify(owner)}`);
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`invalid repo name: ${JSON.stringify(name)}`);
  if (!Number.isInteger(number) || number < 1) throw new Error(`invalid pull request number: ${JSON.stringify(number)}`);
}

function batch(refs, extra) {
  if (!Array.isArray(refs) || refs.length === 0 || refs.length > MAX_BATCH) {
    throw new Error(`a batch takes 1 to ${MAX_BATCH} pull requests`);
  }
  refs.forEach(checkRef);
  const blocks = refs.map(
    (r, i) =>
      `  r${i}: repository(owner: ${JSON.stringify(r.owner)}, name: ${JSON.stringify(r.name)}) { pullRequest(number: ${r.number}) { ...PrFields${extra} } }`,
  );
  return `query {\n${blocks.join('\n')}\n  ${RATE_LIMIT}\n}\n${PR_FIELDS}`;
}

export const detailsQuery = (refs) => batch(refs, '');

export const linkedQuery = (refs) =>
  batch(refs, ' trailerCommits: commits(last: 50) { nodes { commit { oid message } } }');
