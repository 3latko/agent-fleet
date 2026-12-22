---
name: pr-fix
description: Fix the review comments on pull requests with one fresh fixer each, reply to every comment, push to the PR branch, and re-request review. Use when asked to fix the review findings, address review comments, or fix my PRs with review findings.
---

# Fix review comments

Run this in the main chat. Each fixer works on one PR, in parallel with the others.

Starting this skill is the request to push to each PR's own head branch, reply to its comments, and
re-request review. It never merges, approves, resolves threads, force-pushes, pushes to any other
branch, or deploys.

Load the repo policy first (`.claude/agent-fleet.json`, or the defaults). Its `rules` files,
`instructions` file, `checks`, and `commit` style apply to every fixer.

## 1. Pick the PRs

If PR URLs or numbers were given, use those. For "my PRs with review findings", take the open PRs
by the current `gh` user that have unresolved review threads or a review that is not an approval:

```bash
me=$(gh api user --jq .login)
gh pr list --state open --author "$me" --limit 100 \
  --json number,title,headRefName,headRefOid,isCrossRepository,reviewDecision,reviews
```

Leave out a PR from a fork (`isCrossRepository`): the fixer can't push to its branch. Say which
PRs were picked and which were left out, and why.

## 2. Collect the comments and set the round

For each PR, read the review threads (the GraphQL `reviewThreads` query from `pr-review` step 2,
paging when `hasNextPage` is true) and the conversation comments. Keep the threads that are
unresolved and not outdated, plus any reply that asks something. For each, note the comment id
(`databaseId`) of the thread's first comment, its author, `path`, `line`, and the text.

Check each comment against the code before you pass it on. Drop what is plainly wrong or already
fixed, and say so in the report.

Set the round for each PR:

- Round 1: the first fix after a review.
- Round 2: the fix after one re-review. This is the last.

The loop is review, fix, one re-review, one final fix, then stop and hand the PR to a human. Bot
comments that arrive after round 2 are listed in the report, not acted on. If a PR is already past
round 2, don't start a fixer for it: report it and leave it to a human.

Work out the reviewers to re-request: the logins whose comments the fixer addresses, minus bots
and the PR author. The policy's `reviewers` may add to this.

## 3. One fixer per PR, in parallel

For each PR, create a worktree on the PR head branch:

```bash
git fetch origin <head branch>
git worktree add <worktree path> -B <head branch> origin/<head branch>
```

Start one `agent-fleet:pr-fixer` per PR with the Agent tool, all in one message so they run in
parallel, each with `model` set to `sonnet` and `effort` set for that PR: `low` when every comment
is wording or a nit, `high` when a fix touches money, auth, permissions, personal data or stored
data, or when round 1 did not solve it, otherwise `medium`. A level the user names wins. Give each a brief in the delegation format (`repo`,
`worktree`, `branch` = the PR head branch, `policy`), and in the free text:

- The PR number or URL.
- Each comment to address, with its id and thread (the whole thread, in order), the file, and the
  line.
- The round number, 1 or 2.
- The reviewers to re-request.
- To push only to the head branch, never force, and to reply to every comment after the push.

Use `-B` only for a local branch you created for this task. If the head branch is already checked
out in another worktree, stop for that PR and report it.

## 4. Check the results

Read each fixer's result. For each PR, check that:

- Every comment in the list has an answer: fixed, declined with a reason, or a question.
- The fixer pushed (`git ls-remote origin <head branch>` equals its last commit) and its checks
  passed.
- The reviewers were re-requested.

If a fixer returned `blocked` or `failed`, report the reason. Start a replacement only when the
cause is something you can remove (a missing comment id, a busy worktree).

## 5. Finish

Remove the worktrees you created (`git worktree remove --force <path>`). Report per PR: a link, the
comments answered (fixed, declined, questions), the commits, the checks run, the reviews
re-requested, and the bot comments not acted on. If a PR is past round 2, or a fixer failed or was
blocked, say it needs a human.
